#!/usr/bin/env bash
# HOK-3517 replay: a refused head remains evidence while its remediation coder runs.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
MONITOR_SCRIPT_FILE="$REPO_DIR/shared/lib/wavemill-monitor.sh"
source "$REPO_DIR/shared/lib/wavemill-common.sh"
source "$REPO_DIR/shared/lib/session-ownership.sh"
fixture="$REPO_DIR/tests/fixtures/incident-replay/real/hok3517-post-refusal-phase/incident.json"
export WAVEMILL_MONITOR_SOURCE_ONLY=1
WAVEMILL_INSTALL_DIR="$REPO_DIR"
REPO_DIR="$REPO_DIR"
LIB_DIR="$REPO_DIR/shared/lib"
WAVEMILL_LIB_DIR="$LIB_DIR"
STATE_DIR="${TMPDIR:-/tmp}/wavemill-replay-state-$$"
BASE_BRANCH=main
DRY_RUN=true
SESSION="hok3517-replay-$$"
STATE_FILE="$STATE_DIR/workflow-state.json"
WORKTREE_ROOT="${TMPDIR:-/tmp}/wavemill-replay-worktrees-$$"
TASKS_FILE="${TMPDIR:-/tmp}/wavemill-replay-tasks-$$"
POLL_SECONDS=10
MAX_PARALLEL=1
API_TIMEOUT=5
env_file="$(mktemp)"
trap 'rm -f "$env_file" "$TASKS_FILE"; rm -rf "$STATE_DIR" "$WORKTREE_ROOT"' EXIT
cat > "$env_file" <<ENV
SESSION="$SESSION"
STATE_DIR="$STATE_DIR"
STATE_FILE="$STATE_FILE"
REPO_DIR="$REPO_DIR"
WAVEMILL_INSTALL_DIR="$WAVEMILL_INSTALL_DIR"
TOOLS_DIR="$REPO_DIR/tools"
LIB_DIR="$LIB_DIR"
WAVEMILL_LIB_DIR="$WAVEMILL_LIB_DIR"
WORKTREE_ROOT="$WORKTREE_ROOT"
BASE_BRANCH="$BASE_BRANCH"
POLL_SECONDS="$POLL_SECONDS"
MAX_PARALLEL="$MAX_PARALLEL"
API_TIMEOUT="$API_TIMEOUT"
DRY_RUN="$DRY_RUN"
TASKS_FILE="$TASKS_FILE"
ENV
# shellcheck source=../shared/lib/wavemill-monitor.sh
source "$MONITOR_SCRIPT_FILE" "$env_file" >/dev/null 2>&1
set +e +E
trap - ERR
set -uo pipefail

refused_head_prefix="$(jq -r '.incident.metadata.refusedHeadPrefix' "$fixture")"
refused_at="$(jq -r '.incident.metadata.reviewRefusedAt' "$fixture")"
coder_launched_at="$(jq -r '.incident.metadata.coderLaunchedAt' "$fixture")"
coder_interrupted_at="$(jq -r '.incident.metadata.coderInterruptedAt' "$fixture")"
[[ -n "$coder_interrupted_at" ]] || { echo 'incident fixture missing interruption time' >&2; exit 1; }

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp" "$STATE_DIR" "$WORKTREE_ROOT"; rm -f "$env_file" "$TASKS_FILE"' EXIT
wt="$tmp/worktree"
git init -q "$wt"
git -C "$wt" config user.name replay
git -C "$wt" config user.email replay@example.invalid
mkdir -p "$wt/features/replay"
printf 'refused head\n' > "$wt/file"
git -C "$wt" add .
git -C "$wt" commit -qm "refused head $refused_head_prefix"
head="$(git -C "$wt" rev-parse HEAD)"
fd="$wt/features/replay"
mkdir -p "$fd"
# An active review remains the current phase even when coding is not complete.
jq -n '{stage:"review",status:"running",finishedAt:null}' > "$fd/.review-result.json"
jq -n '{stage:"coding",status:"running",finishedAt:null}' > "$fd/.coding-result.json"
[[ "$(resolve_phase "$fd")" == review ]] || { echo 'expected running review to remain the active phase' >&2; exit 1; }
jq -n --arg head "$(git -C "$wt" rev-parse HEAD)" --arg refusedAt "$refused_at" \
  '{stage:"review",status:"failed",finishedAt:$refusedAt,artifacts:{type:"review",reviewHeadSha:$head,exitCode:1,verdict:"not_ready",iterations:1,blockerCount:1,refusedAt:$refusedAt}}' > "$fd/.review-result.json"
jq -n --arg head "$head" --arg refusedAt "$refused_at" \
  '{stage:"review",status:"failed",finishedAt:$refusedAt,artifacts:{type:"review",reviewHeadSha:$head,exitCode:1,verdict:"not_ready",iterations:1,blockerCount:1,refusedAt:$refusedAt}}' > "$fd/.review-result.json"
jq -n --arg launchedAt "2026-12-03T22:03:00-05:00" \
  '{stage:"coding",status:"completed",startedAt:$launchedAt}' > "$fd/.coding-result.json"
# Legacy review evidence without a reviewed head falls back to launch timing:
# no post-refusal coding launch means the completed coder remains review-ready.
jq 'del(.artifacts.reviewHeadSha)' "$fd/.review-result.json" > "$fd/.review-result.legacy.json"
mv "$fd/.review-result.legacy.json" "$fd/.review-result.json"
[[ "$(resolve_phase "$fd")" == review ]] || { echo 'expected legacy refused review to remain review without a remediation launch' >&2; exit 1; }
jq -n --arg head "$head" --arg refusedAt "$refused_at" \
  '{stage:"review",status:"failed",finishedAt:$refusedAt,artifacts:{type:"review",reviewHeadSha:$head,exitCode:1,verdict:"not_ready",iterations:1,blockerCount:1,refusedAt:$refusedAt}}' > "$fd/.review-result.json"
# Before a relaunch is recorded, the settled old coding result leaves the
# refused review current so the failure controller can start remediation.
jq -n --arg head "$head" '{stage:"coding",confidence:"high",commit:$head}' > "$fd/.coding-complete"
jq -n --arg launchedAt "2026-12-03T22:03:00-05:00" \
  '{stage:"coding",status:"completed",startedAt:$launchedAt}' > "$fd/.coding-result.json"
[[ "$(resolve_phase "$fd")" == review ]] || { echo 'expected refused phase before remediation launch' >&2; exit 1; }
# Replay the legacy marker left at the refused head: it has no commit key and
# must not complete the newly launched remediation coding stage.
jq -n '{stage:"coding",confidence:"high"}' > "$fd/.coding-complete"
attempt_ref='{"task_id":"HOK-3517","run_id":"019b4a65-7b3a-7e28-b671-47f6f431c216","stage_attempt_id":"019b4a65-7b3a-7e28-b671-47f6f431c217"}'
jq -n --arg launchedAt "$coder_launched_at" --argjson attemptRef "$attempt_ref" \
  '{stage:"coding",status:"running",startedAt:$launchedAt,launch:{startedAt:$launchedAt,recovery:true},attemptRef:$attemptRef}' > "$fd/.coding-result.json"
session_ownership_append "$fd" "replay-coding-launch" codex coding gpt-6-luna "" "$wt" "$attempt_ref"
[[ "$(resolve_phase "$fd")" == coding ]] || { echo 'expected active remediation phase coding' >&2; exit 1; }
rm "$fd/.coding-complete"
printf 'remediation commit\n' >> "$wt/file"
git -C "$wt" add file && git -C "$wt" commit -qm 'remediation commit'
new_head="$(git -C "$wt" rev-parse HEAD)"
jq -n --arg launchedAt "$coder_launched_at" --argjson attemptRef "$attempt_ref" \
  '{stage:"coding",status:"completed",startedAt:$launchedAt,attemptRef:$attemptRef}' > "$fd/.coding-result.json"
[[ "$(resolve_phase "$fd")" == coding ]] || { echo 'expected unmarked remediation head to remain coding' >&2; exit 1; }
jq -n --arg head "$new_head" '{stage:"coding",confidence:"high",commit:$head}' > "$fd/.coding-complete"
[[ "$(resolve_phase "$fd")" == review ]] || { echo 'expected new coding head to return phase to review' >&2; exit 1; }
echo 'PASS HOK-3517 refusal, stale marker, remediation launch, and new-head review'
