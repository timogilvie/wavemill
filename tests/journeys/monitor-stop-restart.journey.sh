#!/usr/bin/env bash
# Golden journey: incident replay for HOK-3774 (2026-12-23) — verify that
# sending TERM to the monitor process exits it quickly, not hang forever.
#
# The incident: monitor was sent TERM but ignored it and ran forever because
# a combined trap `trap cleanup_dashboard_pane EXIT INT TERM` returned (never
# exited). The fix ensures INT/TERM traps call exit, so the process terminates.
#
# Protects against: monitor absorbing TERM and running forever, hanging all
# callers (supervisor, journeys, CI jobs) at the timeout.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP monitor-stop-restart journey: $reason"
  exit 0
fi

ISSUE="JRN-1"
# Use a simple idle task (doesn't require agent) so the monitor can run
# uninterrupted; we're testing the monitor's signal handling, not the full flow.
export FAKE_AGENT_SCRIPT_DIR
FAKE_AGENT_SCRIPT_DIR="$(cd "$(dirname "$0")/fixtures/happy-path/fake-agent" && pwd)"
journey_init monitor-stop-restart
fakes_linear_add_issue "$ISSUE" "Add journey output file" Todo

journey_start_monitor
journey_set_tick_budget 10

monitor_child_pid() { pgrep -o -g "$JOURNEY_MONITOR_PID" -f "^bash $MONITOR_SCRIPT " 2>/dev/null || true; }
monitor_running() { [[ -n "$(monitor_child_pid)" ]]; }

# Wait for the monitor child process to spawn. Usually happens by tick 1-2.
journey_wait_until "$ISSUE" 5 "monitor process running" monitor_running

# Get the monitor child PID.
MONITOR_PID_BEFORE="$(monitor_child_pid)"
[[ -n "$MONITOR_PID_BEFORE" ]] || journey_fail "no running monitor process found"
journey_log "monitor child running (pid $MONITOR_PID_BEFORE)"

# Incident replay: send TERM directly to the monitor child.
# In the incident, TERM was absorbed and the monitor ran forever.
# The fix ensures it exits with status 143 (TERM exit code).
journey_log "Sending TERM to monitor child pid $MONITOR_PID_BEFORE"
kill -TERM "$MONITOR_PID_BEFORE" 2>/dev/null || true

# Poll with wall-clock time (not journey ticks, since ticks come from the
# monitor's passes). The monitor should exit within 1-2 steps. If still
# running after 3s, the trap didn't exit — the fix failed.
for i in $(seq 1 12); do
  if ! kill -0 "$MONITOR_PID_BEFORE" 2>/dev/null; then
    journey_log "monitor exited on TERM after $((i * 250))ms (exit success)"
    break
  fi
  sleep 0.25
  if [[ $i -eq 12 ]]; then
    journey_fail "monitor did not exit within 3s after TERM — trap handler did not exit"
  fi
done

echo ""
echo "assertion:"
monitor_is_dead() { ! kill -0 "$MONITOR_PID_BEFORE" 2>/dev/null; }
journey_assert "monitor exited quickly on TERM (< 3s)" monitor_is_dead

journey_finish
