#!/usr/bin/env bash
# Golden journey: direct TERM to a running monitor process tests the fix for
# HOK-3774 (incident 2026-12-23). Also covers graceful stop/restart with zero
# operator touches.
#
# Part A — incident replay fixture: send TERM directly to the monitor child PID
# (not the supervisor) and assert it exits within a bound. The incident: monitor
# was sent TERM but ignored it and ran forever. The fix: INT/TERM traps now exit.
#
# Part B — graceful stop and restart after the incident: restart the monitor
# cleanly and let the task land with zero operator touches.
#
# Protects against: the monitor absorbing TERM and running forever, hanging
# supervisor, journeys, and CI jobs at the timeout.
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
monitor_child_pid() { pgrep -o -g "$JOURNEY_MONITOR_PID" -f "^bash $MONITOR_SCRIPT " 2>/dev/null || true; }

journey_wait_until "$ISSUE" 5 "task launched into planning" phase_is planning
MONITOR_PID_BEFORE="$(monitor_child_pid)"
[[ -n "$MONITOR_PID_BEFORE" ]] || journey_fail "no running monitor process found"

# Part A — incident replay: send TERM directly to the monitor child.
# The incident: TERM didn't exit the monitor. The fix ensures it does.
journey_log "Part A: sending TERM to monitor child pid $MONITOR_PID_BEFORE"
kill -TERM "$MONITOR_PID_BEFORE" 2>/dev/null || true

# Poll with wall-clock time (not journey ticks) in a tight bound. The monitor
# should exit within 1-2 steps. If still running after 3s, something is broken.
for i in $(seq 1 12); do
  if ! kill -0 "$MONITOR_PID_BEFORE" 2>/dev/null; then
    journey_log "monitor exited on TERM after $((i * 250))ms"
    break
  fi
  sleep 0.25
  if [[ $i -eq 12 ]]; then
    journey_fail "monitor did not exit after TERM within 3s"
  fi
done

# Part B — after the incident, the supervisor may be restarting the monitor or
# in backoff. We cleanly stop and restart to verify zero operator touches.
journey_log "Part B: stopping and restarting monitor cleanly"
journey_stop_monitor
sleep 1
journey_start_monitor

# Task continues and lands with no intervention needed.
journey_wait_until "$ISSUE" 15 "coding launched after restart"  phase_is coding
journey_wait_until "$ISSUE" 15 "review launched after restart"  phase_is review
journey_wait_until "$ISSUE" 20 "PR merged by tend"              journey_pr_merged
journey_wait_until "$ISSUE" 15 "task reaped after merge"        journey_task_reaped "$ISSUE"

echo ""
echo "assertions:"
journey_assert_landed "$ISSUE"

journey_finish
