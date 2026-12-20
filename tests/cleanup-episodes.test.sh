#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

# shellcheck source=../shared/lib/wavemill-common.sh
source "$REPO_DIR/shared/lib/wavemill-common.sh"
# shellcheck source=../shared/lib/transient-marker.sh
source "$REPO_DIR/shared/lib/transient-marker.sh"

PASS=0
FAIL=0

pass() { echo "  PASS  $1"; PASS=$((PASS + 1)); }
fail() { echo "  FAIL  $1"; FAIL=$((FAIL + 1)); }

check_eq() {
  local name="$1" actual="$2" expected="$3"
  if [[ "$actual" == "$expected" ]]; then
    pass "$name"
  else
    echo "    expected: $expected"
    echo "    actual:   $actual"
    fail "$name"
  fi
}

TEST_TMP="$(mktemp -d)"
trap 'rm -rf "$TEST_TMP"' EXIT

WARN_LOG="$TEST_TMP/warn.log"
: > "$WARN_LOG"
log_warn() { printf '%s\n' "$*" >> "$WARN_LOG"; }
held_warnings() { grep -c "cleanup held" "$WARN_LOG" || true; }

REPO_DIR="$TEST_TMP/repo"
WORKTREE_ROOT="$TEST_TMP/worktrees"
STATE_FILE="$REPO_DIR/.wavemill/workflow-state.json"
BASE_BRANCH="auto/integration"
mkdir -p "$REPO_DIR/.wavemill" "$WORKTREE_ROOT"

git -C "$TEST_TMP" init -q repo
git -C "$REPO_DIR" config user.email "test@example.com"
git -C "$REPO_DIR" config user.name "Test User"
git -C "$REPO_DIR" checkout -q -b "$BASE_BRANCH"
printf 'base\n' > "$REPO_DIR/file.txt"
git -C "$REPO_DIR" add file.txt
git -C "$REPO_DIR" commit -q -m "base"
git -C "$REPO_DIR" update-ref "refs/remotes/origin/$BASE_BRANCH" HEAD
git -C "$REPO_DIR" checkout -q -b task/cleanup-episode
printf 'task\n' >> "$REPO_DIR/file.txt"
git -C "$REPO_DIR" commit -q -am "task"

cat > "$STATE_FILE" <<'JSON'
{
  "tasks": {
    "HOK-2955": {
      "slug": "cleanup-episode",
      "branch": "task/cleanup-episode",
      "status": "merged",
      "phase": "done",
      "lifecycle": {
        "schemaVersion": 1,
        "workflowOutcome": "merged",
        "resourceDisposition": "reaping",
        "retention": {
          "reason": "cleanup-started"
        }
      }
    }
  }
}
JSON

export WAVEMILL_TEST_NOW_EPOCH=1000

echo "=== Cleanup Episodes ==="

candidate="$(cleanup_episode_candidate_json "HOK-2955" "cleanup-episode" "" "")"
fingerprint="$(jq -r '.fingerprint' <<<"$candidate")"
cleanup_episode_record_outcome "HOK-2955" "retained" "expected-preservation" "local-work-preserved" "$candidate"

check_eq "retained episode records resource disposition" \
  "$(jq -r '.tasks["HOK-2955"].lifecycle.resourceDisposition' "$STATE_FILE")" "retained"
check_eq "retained episode records fingerprint" \
  "$(jq -r '.tasks["HOK-2955"].lifecycle.cleanupEpisode.fingerprint' "$STATE_FILE")" "$fingerprint"

# Write a held marker directly (as the TS decider's retain branch would).
wt_dir_for_test="$WORKTREE_ROOT/cleanup-episode"
mkdir -p "$wt_dir_for_test/features/cleanup-episode"
wt_hold_dir="$(cleanup_hold_dir "HOK-2955" "$wt_dir_for_test")"
wt_head="$(git -C "$REPO_DIR" rev-parse HEAD)"
cleanup_hold_record "$wt_hold_dir" "HOK-2955" "$wt_head" "test-retain" "head,operator-event,deadline"

check_eq "held marker causes should_attempt to skip" \
  "$(WORKTREE_ROOT="$WORKTREE_ROOT" cleanup_episode_should_attempt "HOK-2955" "cleanup-episode" "" "")" "skip"
check_eq "explicit inbox cleanup retries a retained episode" \
  "$(completion_reason="operator terminal inbox cleanup" WORKTREE_ROOT="$WORKTREE_ROOT" cleanup_episode_should_attempt "HOK-2955" "cleanup-episode" "" "")" "attempt"

printf 'new head\n' >> "$REPO_DIR/file.txt"
git -C "$REPO_DIR" commit -q -am "new head"
check_eq "changed local head rearms cleanup" \
  "$(cleanup_episode_should_attempt "HOK-2955" "cleanup-episode" "" "")" "attempt"

state_mutate "$STATE_FILE" '.tasks["HOK-2955"].lifecycle.cleanupEpisode = {"disposition":"retained"}' >/dev/null 2>&1
check_eq "malformed cleanup episode fails closed to attempt" \
  "$(cleanup_episode_should_attempt "HOK-2955" "cleanup-episode" "" "")" "attempt"

# --- Spent decision marker tests ---
# Reset state so we can test the hold / spent marker lifecycle.
# Remove the worktree dir so cleanup_hold_dir uses the repo fallback path.
state_mutate "$STATE_FILE" '
  .tasks["HOK-2955"].lifecycle.resourceDisposition = "reaping"
  | del(.tasks["HOK-2955"].lifecycle.cleanupEpisode)
' >/dev/null
rm -rf "$wt_dir_for_test"

decision_dir="$(cleanup_hold_dir "HOK-2955" "")"
mkdir -p "$decision_dir"
head_sha="$(git -C "$REPO_DIR" rev-parse HEAD)"

# Write a held verdict as the TS decider would on a 'retain' result.
cleanup_hold_record "$decision_dir" "HOK-2955" "$head_sha" "test-retained" "head,operator-event,deadline"
check_eq "repo-fallback held marker causes should_attempt to skip" \
  "$(cleanup_episode_should_attempt "HOK-2955" "cleanup-episode" "" "")" "skip"

# Mark the decision spent (physical step failure).
cleanup_decision_mark_spent "$decision_dir" "HOK-2955" "$head_sha" "test-failure"
check_eq "spent marker is not a held verdict" \
  "$(jq -e '.detail.held == true' "$decision_dir/.cleanup-decision.json" >/dev/null 2>&1 && echo yes || echo no)" "no"
check_eq "spent marker causes should_attempt to attempt" \
  "$(cleanup_episode_should_attempt "HOK-2955" "cleanup-episode" "" "")" "attempt"

echo ""
echo "=== rc 10 (head-drift) does not charge bounded_retry_increment ==="

# Reset state to a clean reaping state for this test.
state_mutate "$STATE_FILE" '
  .tasks["HOK-2955"].lifecycle.resourceDisposition = "reaping"
  | del(.tasks["HOK-2955"].lifecycle.cleanupEpisode)
' >/dev/null 2>&1 || true

RETRY_INCREMENT_CALLS=0
bounded_retry_increment() { RETRY_INCREMENT_CALLS=$((RETRY_INCREMENT_CALLS + 1)); }
safe_remove_task_worktree_and_branch() { WAVEMILL_CLEANUP_OUTCOME="retain_unverifiable"; return 10; }
archive_stage_artifacts() { return 0; }

rc10_rc=0
cleanup_completed_task "HOK-2955" "cleanup-episode" "test" || rc10_rc=$?

check_eq "head-drift (rc 10) does not charge bounded_retry_increment" \
  "$RETRY_INCREMENT_CALLS" "0"
check_eq "head-drift (rc 10) returns non-zero (no reap)" "$rc10_rc" "1"

echo
if [[ "$FAIL" -eq 0 ]]; then
  echo "All $PASS assertions passed."
else
  echo "$FAIL assertion(s) failed; $PASS passed."
  exit 1
fi
