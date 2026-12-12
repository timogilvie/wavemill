#!/usr/bin/env bash
# HOK-3605: a test launcher inherits the live task environment but receives a
# different explicit issue. Its ownership and exit records belong to AUTO-1.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
# This temp-repo regression may run inside a live fake task environment. Keep
# its resolver checks scoped to the fixture rather than the monitor's roots.
unset WORKTREE_ROOT WAVEMILL_MILLED_REPO_DIR WAVEMILL_WT_DIR
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"; rm -f /tmp/hok3605-stray-*-autonomous-launcher.sh /tmp/hok3605-stray-*-exit-record.sh' EXIT
export REPO_DIR="$TMP/repo" STATE_FILE="$TMP/workflow-state.json" TOOLS_DIR="$SCRIPT_DIR/../tools"
mkdir -p "$REPO_DIR" "$TMP/bin"
git -C "$REPO_DIR" init -q
source "$SCRIPT_DIR/../shared/lib/agent-adapters.sh"
source "$SCRIPT_DIR/lib/state-fixtures.sh"

make_task() {
  local issue="$1" slug="$2"
  local wt="$TMP/worktrees/$slug"
  mkdir -p "$wt/features/$slug"
  git -C "$wt" init -q
  fixture_workflow_state "$STATE_FILE" "$issue" slug="$slug" worktree="$wt" sdkRunId="019b4a65-7b3a-7e28-b671-47f6a431c216"
}
make_task LIVE-1 live-task
make_task AUTO-1 auto-task
LIVE_FEATURE="$TMP/worktrees/live-task/features/live-task"
AUTO_FEATURE="$TMP/worktrees/auto-task/features/auto-task"
export WAVEMILL_FEATURE_DIR="$LIVE_FEATURE" WAVEMILL_FEATURE_SLUG=live-task WAVEMILL_SLUG=live-task
export WAVEMILL_SESSION=live-session WAVEMILL_ISSUE=LIVE-1

cat > "$TMP/bin/claude" <<'STUB'
#!/usr/bin/env bash
exit 0
STUB
chmod +x "$TMP/bin/claude"
export PATH="$TMP/bin:$PATH"
agent_resolve_dashboard_pid() { printf '\n'; }
agent_tmux_target() { printf 'session:window\n'; }
agent_tmux_guard_export_command() { printf 'true\n'; }
agent_prepare_pane_for_launch() { return 0; }
agent_hydrate_repo_env_in_pane() { return 0; }
agent_write_initial_status() { return 0; }
agent_supersede_terminal_hook() { return 0; }
agent_send_tmux_guarded_command() { return 0; }
tmux() { return 0; }
printf 'stub task\n' > "$TMP/instructions.txt"
agent_launch_autonomous "hok3605-stray-auto" coding "$TMP/instructions.txt" claude "" AUTO-1 || true
launcher=/tmp/hok3605-stray-auto-AUTO-1-autonomous-launcher.sh
[[ -f "$launcher" ]] || { echo 'FAIL: launcher was not generated' >&2; exit 1; }
( cd "$TMP/worktrees/auto-task" && bash "$launcher" >/dev/null 2>&1 )
[[ -s "$AUTO_FEATURE/.session-ownership.jsonl" ]] || { echo 'FAIL: explicit AUTO-1 feature dir has no ownership row' >&2; exit 1; }
[[ ! -e "$LIVE_FEATURE/.session-ownership.jsonl" && ! -e "$LIVE_FEATURE/.terminal-history.jsonl" ]] || { echo 'FAIL: inherited live feature dir received stray evidence' >&2; exit 1; }
jq -e -s 'length == 1 and .[0].attemptRef.task_id == "AUTO-1"' "$AUTO_FEATURE/.session-ownership.jsonl" >/dev/null
jq -e -s 'length == 1 and .[0].payload.attemptRef.task_id == "AUTO-1" and (. [0].payload.attemptRef.stage_attempt_id | type == "string")' "$AUTO_FEATURE/.terminal-history.jsonl" >/dev/null
launch_ref="$(jq -r '.attemptRef.stage_attempt_id' "$AUTO_FEATURE/.session-ownership.jsonl")"
exit_ref="$(jq -r '.payload.attemptRef.stage_attempt_id' "$AUTO_FEATURE/.terminal-history.jsonl")"
[[ "$launch_ref" == "$exit_ref" ]] || { echo 'FAIL: exit attempt differs from launch attempt' >&2; exit 1; }
echo 'PASS: stray launch and exit evidence are stamped to AUTO-1, not the inherited live task'
