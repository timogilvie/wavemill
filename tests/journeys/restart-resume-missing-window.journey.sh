#!/usr/bin/env bash
# Restart an in-flight task with its recorded window gone.
set -euo pipefail
# shellcheck source=tests/journeys/harness.sh
source "$(dirname "$0")/harness.sh"
reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP restart-resume-missing-window journey: $reason"
  exit 0
fi
ISSUE="JRN-1"
export FAKE_AGENT_SCRIPT_DIR
FAKE_AGENT_SCRIPT_DIR="$(cd "$(dirname "$0")/fixtures/restart-resume-missing-window/fake-agent" && pwd)"
journey_init restart-resume-missing-window
fakes_linear_add_issue "$ISSUE" "Resume a lost coding window" Todo
journey_start_monitor
journey_set_tick_budget 100
journey_wait_until "$ISSUE" 30 "backlog offers task" journey_backlog_offers "$ISSUE"
journey_command "select 1"
phase_is() { [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
coder_started() { [[ -f "$(journey_feature_dir "$ISSUE")/restart-coder-started" ]]; }
journey_wait_until "$ISSUE" 8 "coding launched" phase_is coding
journey_wait_until "$ISSUE" 8 "coder is in flight" coder_started
# Stop the supervisor and its monitor before ending the old session, as on restart.
monitor_pgid="$(ps -o pgid= -p "$JOURNEY_MONITOR_PID" | tr -d ' ')"
kill -KILL -- "-$monitor_pgid" 2>/dev/null || true
wait "$JOURNEY_MONITOR_PID" 2>/dev/null || true
JOURNEY_MONITOR_PID=""
feature_dir="$(journey_feature_dir "$ISSUE")"
target="$(term_task_window_target "$SESSION" "$ISSUE" "$(basename "$feature_dir")" "$STATE_FILE" "$(dirname "$(dirname "$feature_dir")")")"
tmux kill-window -t "$target"
journey_start_monitor
restart_tick="$(journey_tick)"
recovery_launch_requested() { [[ "$(grep -c "Launching coding phase for $ISSUE" "$JOURNEY_TMP/logs/status.log" 2>/dev/null || true)" -ge 2 ]]; }
coding_relaunched() { [[ "$(journey_agent_launch_count "$ISSUE" coding)" -ge 2 ]]; }
journey_wait_until "$ISSUE" 2 "coding recovery launch requested" recovery_launch_requested
journey_assert "relaunch did not wait for the stall window" test "$(( $(journey_tick) - restart_tick ))" -le 2
journey_wait_until "$ISSUE" 8 "second coding agent started" coding_relaunched
journey_assert_no_unhandled_fake_calls
journey_finish
