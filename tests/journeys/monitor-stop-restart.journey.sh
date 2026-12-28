#!/usr/bin/env bash
# Golden journey: direct TERM to a running monitor process, and graceful
# stop/restart with zero operator touches.
#
# Part A — incident replay fixture (HOK-3774, 2026-12-23): send TERM directly
# to the monitor child PID (not the supervisor) and assert it exits within a
# bound (the incident: "six seconds later it was still running" before the fix).
#
# Part B — graceful stop and restart: bring the monitor down cleanly with
# `journey_stop_monitor` (the bounded "quit" path), then restart it, let the
# task in flight land to merged/reaped, and assert no operator touches.
#
# Protects against: the monitor absorbing TERM and running forever, leaving
# supervisor, journeys, and CI jobs hung at the job timeout. The incident
# occurred when a combined trap `trap cleanup_dashboard_pane EXIT INT TERM`
# returned, never exited, so TERM was absorbed.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP monitor-stop-restart journey: $reason"
  exit 0
fi

ISSUE="JRN-1"
export FAKE_AGENT_SCRIPT_DIR
FAKE_AGENT_SCRIPT_DIR="$(cd "$(dirname "$0")/fixtures/happy-path/fake-agent" && pwd)"
journey_init monitor-stop-restart
fakes_linear_add_issue "$ISSUE" "Add journey output file" Todo

journey_start_monitor
journey_set_tick_budget 60
journey_wait_until "$ISSUE" 5 "backlog offers $ISSUE" journey_backlog_offers "$ISSUE"
journey_command "select 1"

phase_is() { [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
# The monitor process itself: the oldest `bash <monitor script> ...` in the
# spawned process group (the supervisor's own command line starts with its
# script, and the monitor's subshells are younger).
monitor_child_pid() { pgrep -o -g "$JOURNEY_MONITOR_PID" -f "^bash $MONITOR_SCRIPT " 2>/dev/null || true; }

journey_wait_until "$ISSUE" 5 "task launched into planning" phase_is planning
MONITOR_PID_BEFORE_TERM="$(monitor_child_pid)"
[[ -n "$MONITOR_PID_BEFORE_TERM" ]] || journey_fail "no running monitor process found"

# Part A — incident replay: send TERM directly to the monitor child.
# In the incident, it took TERM but kept running. The fix: INT/TERM traps exit.
journey_log "sending TERM to monitor child pid $MONITOR_PID_BEFORE_TERM"
kill -TERM "$MONITOR_PID_BEFORE_TERM"

# Poll in tight bound (0.25s intervals, up to 3s total). The monitor should exit
# within 1-2 steps. If it's still running after 3s, something is broken.
monitor_dead_within_bound() {
  local i
  for i in $(seq 1 12); do
    ! kill -0 "$MONITOR_PID_BEFORE_TERM" 2>/dev/null && return 0
    sleep 0.25
  done
  return 1
}

journey_wait_until "$ISSUE" 1 "monitor exits after TERM (within 3s)" monitor_dead_within_bound
journey_log "monitor child exited after TERM"

# Part B — graceful stop and restart: the supervisor should still be running
# (TERM to the child doesn't directly kill the supervisor), so we can stop it
# cleanly with journey_stop_monitor, then restart it.
journey_wait_until "$ISSUE" 1 "supervisor still alive (waits a bit)" \
  'kill -0 "$JOURNEY_MONITOR_PID" 2>/dev/null'

journey_log "stopping monitor cleanly with journey_stop_monitor"
journey_stop_monitor

journey_log "restarting monitor"
journey_start_monitor

# The task in flight should resume and land with no operator touches.
# The default JOURNEY_EXPECT_ATTENTION=0 (checked by journey_assert_landed) means
# ".needs-attention" must never appear at any tick — that's the "zero operator
# touches" assertion the acceptance item requires.
journey_wait_until "$ISSUE" 15 "coding launched after restart"  phase_is coding
journey_wait_until "$ISSUE" 15 "review launched after restart"  phase_is review
journey_wait_until "$ISSUE" 20 "PR merged by tend"              journey_pr_merged
journey_wait_until "$ISSUE" 15 "task reaped after merge"        journey_task_reaped "$ISSUE"

echo ""
echo "assertions:"
journey_assert "monitor process exited after direct TERM" \
  ! kill -0 "$MONITOR_PID_BEFORE_TERM" 2>/dev/null
journey_assert_landed "$ISSUE"

journey_finish
