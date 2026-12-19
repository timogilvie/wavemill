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

incident_fixture="$SCRIPT_DIR/fixtures/incident-replay/real/hok3546-dash-slug-cleanup.json"
issue="$(jq -r '.initialState.task.issue' "$incident_fixture")"
slug="$(jq -r '.initialState.task.slug' "$incident_fixture")"
title="$(jq -r '.initialState.task.title' "$incident_fixture")"

tmp="$(mktemp -d)"
trap 'fakes_teardown; rm -rf "$tmp"' EXIT
fakes_setup "$tmp/fakes" "acme/dash-slug-cleanup" "auto/integration"
REPO_DIR="$FAKE_REPO_DIR"
WORKTREE_ROOT="$tmp/worktrees"
mkdir -p "$WORKTREE_ROOT"
git -C "$REPO_DIR" worktree add -q -b "task/$slug" "$WORKTREE_ROOT/$slug"
mkdir -p "$WORKTREE_ROOT/$slug/features/$slug"
STATE_FILE="$REPO_DIR/workflow-state.json"
fixture_workflow_state "$STATE_FILE" "$issue" slug="$slug" title="$title" branch="task/$slug" \
  worktree="$WORKTREE_ROOT/$slug" pr= status=merged phase=done
set_task_lifecycle_disposition() { :; }
wavemill_release_terminal_pane() { return 0; }
safe_remove_task_worktree_and_branch() { WAVEMILL_CLEANUP_OUTCOME="safe_ancestor"; return 0; }
cleanup_remote_task_branch() { return 0; }
BASE_BRANCH="auto/integration"
export WAVEMILL_TEST_NOW_EPOCH=1000

captured=()
# shellcheck disable=SC2329 # called indirectly by archive_stage_artifacts
wavemill_run_tool() {
  captured=("$@")
  return 0
}

archive_stage_artifacts "$issue" "$slug"
[[ "${captured[*]}" == *"--slug=$slug"* ]] || {
  echo "archive did not pass dash-leading slug as one option token: ${captured[*]}" >&2
  exit 1
}
for arg in "${captured[@]}"; do
  [[ "$arg" != "--slug" ]] || {
    echo "archive passed slug as a separate option value" >&2
    exit 1
  }
done

# Archive refusal must be handled gracefully: the physical step returns 0,
# worktree is preserved, and the decision is charged to bounded-retry.
wavemill_run_tool() { return 1; }
if ! cleanup_completed_task "$issue" "$slug" "post-review cleanup"; then
  echo "archive refusal escaped cleanup as an unhandled failure" >&2
  exit 1
fi
[[ -d "$WORKTREE_ROOT/$slug" ]] || {
  echo "cleanup released worktree after archive refusal" >&2
  exit 1
}
# Spent decision marker must have been written (bounded-retry charged).
[[ -f "$WORKTREE_ROOT/$slug/features/$slug/.cleanup-decision.json" ]] || {
  echo "archive refusal did not write a spent decision marker" >&2
  exit 1
}
# No held verdict: cleanup_episode_should_attempt returns 'attempt' (backoff is
# in bounded-retry, not the held-marker gate).
[[ "$(cleanup_episode_should_attempt "$issue" "$slug")" == "attempt" ]] || {
  echo "archive refusal wrote an unexpected held verdict (expected attempt)" >&2
  exit 1
}

# A successful archive on the next call reaps the task and removes state.
wavemill_run_tool() { return 0; }
if ! cleanup_completed_task "$issue" "$slug" "archive recovered"; then
  echo "cleanup did not recover after a later archive success" >&2
  exit 1
fi
[[ "$(jq -r --arg issue "$issue" '.tasks[$issue] == null' "$STATE_FILE")" == "true" ]] || {
  echo "successful archive recovery did not reap task state" >&2
  exit 1
}

[[ "$slug" == "-epic-workflow-classifier-v0-in-shadow" ]]
[[ "$(jq -r '.expected.archiveOption' "$incident_fixture")" == '--slug=<value>' ]]
[[ "$(jq -r '.schemaVersion' "$incident_fixture")" == 'incident-fixture/1' ]]
[[ "$(jq -r '.observations[0].evidence[0].key' "$incident_fixture")" == 'monitor:HOK-3546:dash-slug-archive-refusal' ]]
echo "dash-leading slug is passed unambiguously and archive refusal is bounded"
