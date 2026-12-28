#!/usr/bin/env bash
# Golden journey: incident replay for HOK-3774 (2026-12-23) plus the "zero
# operator touches" acceptance item, covered in one journey since both are
# about the same process.
#
# Part A — incident replay: with a task in flight, send TERM directly to the
# monitor child (not the supervisor) — the literal 2026-12-23 incident ("I
# sent the monitor SIGTERM by hand"). The fix ensures the combined trap
# `trap cleanup_dashboard_pane EXIT INT TERM` no longer absorbs it, so the
# child must exit within a small bound instead of running forever.
#
# Part B — graceful stop and restart, zero operator touches: bring the
# supervisor+monitor down cleanly through the harness's bounded "quit" path,
# restart them, and let the same in-flight task land normally.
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
journey_wait_until "$ISSUE" 8  "task launched into planning" phase_is planning
# Reach review (coding's agent has already finished and opened its PR)
# before killing the monitor, so the incident replay exercises only the
# monitor's own signal handling — not a race with a live agent pane.
journey_wait_until "$ISSUE" 15 "task in flight reaches review" phase_is review

# The monitor process itself: the oldest `bash <monitor script> ...` in the
# spawned process group (the supervisor's own command line starts with its
# script, and the monitor's subshells are younger).
monitor_child_pid() { pgrep -o -g "$JOURNEY_MONITOR_PID" -f "^bash $MONITOR_SCRIPT " 2>/dev/null || true; }

MONITOR_PID_BEFORE="$(monitor_child_pid)"
[[ -n "$MONITOR_PID_BEFORE" ]] || journey_fail "no running monitor process found"
journey_log "monitor child running (pid $MONITOR_PID_BEFORE)"

# Part A: incident replay. In the incident, TERM was absorbed and the
# monitor ran forever. The fix ensures it exits with status 143 (TERM).
journey_log "Sending TERM to monitor child pid $MONITOR_PID_BEFORE"
kill -TERM "$MONITOR_PID_BEFORE" 2>/dev/null || true

# Poll with wall-clock time (not journey ticks, since ticks come from the
# monitor's passes). If still running after 3s, the trap didn't exit.
for i in $(seq 1 12); do
  if ! kill -0 "$MONITOR_PID_BEFORE" 2>/dev/null; then
    journey_log "monitor exited on TERM after $((i * 250))ms"
    break
  fi
  sleep 0.25
  if [[ $i -eq 12 ]]; then
    journey_fail "monitor did not exit within 3s after TERM — trap handler did not exit"
  fi
done

echo ""
echo "Part A assertion:"
monitor_is_dead() { ! kill -0 "$MONITOR_PID_BEFORE" 2>/dev/null; }
journey_assert "monitor exited quickly on TERM (< 3s)" monitor_is_dead

# Part B: graceful stop and restart, zero operator touches. The supervisor
# (still $JOURNEY_MONITOR_PID) auto-relaunched a monitor child after Part A's
# TERM; journey_stop_monitor's bounded "quit" brings supervisor+monitor down
# cleanly regardless of that internal retry state.
journey_stop_monitor
# The monitor never acknowledges a "quit" line's offset (it relies on the
# process exiting instead), so the restarted monitor below would otherwise
# replay this same stale "quit" from the recreated command file and exit
# immediately.
rm -f "/tmp/wavemill-${SESSION}-commands" 2>/dev/null || true
journey_start_monitor

# The task was already in review when the monitor was killed; after the
# restart it keeps moving, all the way to merged and reaped.
journey_wait_until "$ISSUE" 15 "PR merged by tend"       journey_pr_merged
journey_wait_until "$ISSUE" 8  "task reaped after merge" journey_task_reaped "$ISSUE"

echo ""
echo "Part B assertions:"
journey_assert_landed "$ISSUE"

journey_finish
