#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
# shellcheck disable=SC1091
source "$REPO_DIR/shared/lib/wavemill-common.sh"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
REPO_DIR="$tmp/repo"
WORKTREE_ROOT="$tmp/worktrees"
mkdir -p "$REPO_DIR" "$WORKTREE_ROOT/-epic-foo"
STATE_FILE="$REPO_DIR/workflow-state.json"
printf '{"tasks":{"HOK-3546":{"pr":""}}}\n' > "$STATE_FILE"
cleanup_episode_enabled() { return 0; }
cleanup_episode_candidate_json() { printf '{"fingerprint":"dash-slug"}'; }
cleanup_episode_record_outcome() { printf '%s\n' "$4" >> "$tmp/episode-outcomes"; }
set_task_lifecycle_disposition() { :; }
cleanup_hold_dir() { printf '%s\n' "$tmp/cleanup-hold"; }
cleanup_hold_head() { printf '%s\n' ""; }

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

# Exercise the real completed-task caller: a handled archive refusal is
# recorded for the persistent cleanup episode and must not escape as a
# monitor command failure.
wavemill_run_tool() { return 1; }
export WAVEMILL_TERMINAL_INBOX_CLEANUP=1
if ! cleanup_completed_task HOK-3546 -epic-foo "post-review cleanup"; then
  echo "archive refusal escaped cleanup as an unhandled failure" >&2
  exit 1
fi
[[ "$(cat "$tmp/episode-outcomes")" == "archive-stage-artifacts-failed" ]] || {
  echo "archive refusal was not recorded in the cleanup episode" >&2
  exit 1
}

incident_fixture="$SCRIPT_DIR/fixtures/incident-replay/real/hok3546-dash-slug-cleanup.json"
[[ "$(jq -r '.slug' "$incident_fixture")" == "-epic-workflow-classifier-v0-in-shadow" ]]
[[ "$(jq -r '.expected.archiveOption' "$incident_fixture")" == '--slug=<value>' ]]
echo "dash-leading slug is passed unambiguously and archive refusal is handled"
