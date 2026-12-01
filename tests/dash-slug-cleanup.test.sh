#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
# shellcheck disable=SC1091
source "$REPO_DIR/tests/lib/state-fixtures.sh"
# shellcheck disable=SC1091
source "$REPO_DIR/tests/fakes/lib.sh"
# shellcheck disable=SC1091
source "$REPO_DIR/shared/lib/wavemill-common.sh"
# shellcheck disable=SC1091
source "$REPO_DIR/shared/lib/transient-marker.sh"

tmp="$(mktemp -d)"
trap 'fakes_teardown; rm -rf "$tmp"' EXIT
fakes_setup "$tmp/fakes" "acme/dash-slug-cleanup" "auto/integration"
REPO_DIR="$FAKE_REPO_DIR"
WORKTREE_ROOT="$tmp/worktrees"
mkdir -p "$WORKTREE_ROOT"
git -C "$REPO_DIR" worktree add -q -b "task/-epic-foo" "$WORKTREE_ROOT/-epic-foo"
mkdir -p "$WORKTREE_ROOT/-epic-foo/features/-epic-foo"
STATE_FILE="$REPO_DIR/workflow-state.json"
fixture_workflow_state "$STATE_FILE" HOK-3546 slug=-epic-foo branch=task/-epic-foo \
  worktree="$WORKTREE_ROOT/-epic-foo" pr= status=merged phase=done
set_task_lifecycle_disposition() { :; }
wavemill_release_terminal_pane() { return 0; }
safe_remove_task_worktree_and_branch() { WAVEMILL_CLEANUP_OUTCOME="safe_ancestor"; return 0; }
cleanup_remote_task_branch() { return 0; }
BASE_BRANCH="auto/integration"
export WAVEMILL_TEST_NOW_EPOCH=1000
export WAVEMILL_CLEANUP_EPISODE_JITTER_RATIO=0
export WAVEMILL_CLEANUP_EPISODE_BACKOFF_BASE_SECONDS=10
export WAVEMILL_CLEANUP_EPISODE_MAX_ATTEMPTS=3

captured=()
# shellcheck disable=SC2329 # called indirectly by archive_stage_artifacts
wavemill_run_tool() {
  captured=("$@")
  return 0
}

archive_stage_artifacts HOK-3546 -epic-foo
[[ "${captured[*]}" == *"--slug=-epic-foo"* ]] || {
  echo "archive did not pass dash-leading slug as one option token: ${captured[*]}" >&2
  exit 1
}
for arg in "${captured[@]}"; do
  [[ "$arg" != "--slug" ]] || {
    echo "archive passed slug as a separate option value" >&2
    exit 1
  }
done

# Exercise repeated real cleanup callers. Archive refusals must remain handled,
# back off through the existing cleanup episode, recover on success, and only
# hold resources after the bounded retry budget is exhausted.
wavemill_run_tool() { return 1; }
if ! cleanup_completed_task HOK-3546 -epic-foo "post-review cleanup"; then
  echo "archive refusal escaped cleanup as an unhandled failure" >&2
  exit 1
fi
[[ "$(jq -r '.tasks["HOK-3546"].lifecycle.cleanupEpisode.lastOutcome' "$STATE_FILE")" == "archive-stage-artifacts-failed" ]] || {
  echo "archive refusal was not recorded in the cleanup episode" >&2
  exit 1
}
[[ "$(WAVEMILL_TEST_NOW_EPOCH=1005 cleanup_episode_should_attempt HOK-3546 -epic-foo)" == "skip" ]] || {
  echo "archive refusal did not back off before the next retry" >&2
  exit 1
}

# A successful archive before exhaustion permits the existing cleanup flow to
# finish and clears the retained task state rather than leaving a permanent hold.
wavemill_run_tool() { return 0; }
if ! WAVEMILL_TEST_NOW_EPOCH=1010 cleanup_completed_task HOK-3546 -epic-foo "archive recovered"; then
  echo "cleanup did not recover after a later archive success" >&2
  exit 1
fi
[[ "$(jq -r '.tasks["HOK-3546"] == null' "$STATE_FILE")" == "true" ]] || {
  echo "successful archive recovery did not reap task state" >&2
  exit 1
}

# Re-seed the dash-slug task and exhaust the shared episode budget. The third
# handled failure creates one held escalation and retains the worktree.
fixture_workflow_state "$STATE_FILE" HOK-3546 slug=-epic-foo branch=task/-epic-foo \
  worktree="$WORKTREE_ROOT/-epic-foo" pr= status=merged phase=done
wavemill_run_tool() { return 1; }
for now in 2000 2010 2030; do
  [[ "$(WAVEMILL_TEST_NOW_EPOCH="$now" cleanup_episode_should_attempt HOK-3546 -epic-foo)" == "attempt" ]] || {
    echo "cleanup episode did not admit due archive retry at $now" >&2
    exit 1
  }
  if ! WAVEMILL_TEST_NOW_EPOCH="$now" cleanup_completed_task HOK-3546 -epic-foo "persistent archive refusal"; then
    echo "archive refusal escaped cleanup at attempt $now" >&2
    exit 1
  fi
done
[[ "$(jq -r '.tasks["HOK-3546"].lifecycle.cleanupEpisode.disposition' "$STATE_FILE")" == "needs-user" ]] || {
  echo "archive refusal did not exhaust through the cleanup episode" >&2
  exit 1
}
[[ -d "$WORKTREE_ROOT/-epic-foo" ]] || {
  echo "cleanup released resources after archive exhaustion" >&2
  exit 1
}
[[ -f "$WORKTREE_ROOT/-epic-foo/features/-epic-foo/.cleanup-decision.json" ]] || {
  echo "archive exhaustion did not write its single held escalation" >&2
  exit 1
}
[[ "$(WAVEMILL_TEST_NOW_EPOCH=3000 cleanup_episode_should_attempt HOK-3546 -epic-foo)" == "skip" ]] || {
  echo "exhausted archive episode retried unchanged input" >&2
  exit 1
}

incident_fixture="$SCRIPT_DIR/fixtures/incident-replay/real/hok3546-dash-slug-cleanup.json"
[[ "$(jq -r '.initialState.task.slug' "$incident_fixture")" == "-epic-workflow-classifier-v0-in-shadow" ]]
[[ "$(jq -r '.expected.archiveOption' "$incident_fixture")" == '--slug=<value>' ]]
[[ "$(jq -r '.schemaVersion' "$incident_fixture")" == 'incident-fixture/1' ]]
[[ "$(jq -r '.observations[0].evidence[0].key' "$incident_fixture")" == 'monitor:HOK-3546:dash-slug-archive-refusal' ]]
echo "dash-leading slug is passed unambiguously and archive refusal is bounded"
