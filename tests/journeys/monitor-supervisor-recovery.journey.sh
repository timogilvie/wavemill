#!/usr/bin/env bash
# Golden journey: the monitor fails to release the backstage-health state lock
# mid-task, the way it did on 2026-11-28 (HOK-3526), and the task still lands
# with no operator touch.
#
# Protects against: a best-effort health write taking the monitor loop down
# (the recorded incident: nothing restarted it and the mill sat stale for 98
# minutes), and a contained failure leaving the health lock held by the live
# monitor so health can never be written again.
#
# The failure is real: the production supervisor runs the production monitor,
# and the rename inside the monitor's own state_lock_release fails through the
# shared rename-fault fake. Nothing here kills a process or calls a recovery
# function.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP monitor-supervisor-recovery journey: $reason"
  exit 0
fi

ISSUE="JRN-1"
FIXTURE="$JOURNEY_INSTALL_DIR/tests/fixtures/incident-replay/real/hok3526-monitor-lock-release.json"
export FAKE_AGENT_SCRIPT_DIR
FAKE_AGENT_SCRIPT_DIR="$(cd "$(dirname "$0")/fixtures/happy-path/fake-agent" && pwd)"
journey_init monitor-supervisor-recovery
fakes_linear_add_issue "$ISSUE" "Add journey output file" Todo

# The recorded failure shape: which lock failed to release, and that the
# monitor command then exited non-zero.
[[ "$(jq -r '.failure.failureKind' "$FIXTURE")" == "state-lock-release" ]] \
  || journey_fail "incident fixture does not record a state-lock release failure"
[[ "$(jq -r '.incident.metadata.monitorExitStatus' "$FIXTURE")" != "0" ]] \
  || journey_fail "incident fixture does not record the monitor exiting"
HEALTH_FILE="$STATE_DIR/backstage-health.json"
HEALTH_LOCK="$STATE_DIR/$(jq -r '.incident.metadata.lockPath | split("/") | last' "$FIXTURE")"
[[ "$HEALTH_LOCK" == "$HEALTH_FILE.lock" ]] \
  || journey_fail "incident fixture names a lock other than the backstage-health lock: $HEALTH_LOCK"

# Before the monitor starts, so the supervisor and the monitor inherit it.
fakes_enable_rename_faults
journey_start_monitor
journey_set_tick_budget 60
journey_wait_until "$ISSUE" 5 "backlog offers $ISSUE" journey_backlog_offers "$ISSUE"
journey_command "select 1"

phase_is() { [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
# The monitor process itself: the oldest `bash <monitor script> ...` in the
# spawned process group (the supervisor's own command line starts with its
# script, and the monitor's subshells are younger).
monitor_child_pid() { pgrep -o -g "$JOURNEY_MONITOR_PID" -f "^bash $MONITOR_SCRIPT " 2>/dev/null || true; }
monitor_heartbeat() { jq -r '.services.monitor.heartbeatAt // empty' "$HEALTH_FILE" 2>/dev/null || true; }

journey_wait_until "$ISSUE" 5 "task launched into planning" phase_is planning
monitor_publishes_health() { [[ -n "$(monitor_heartbeat)" ]]; }
journey_wait_until "$ISSUE" 5 "monitor publishes its liveness" monitor_publishes_health
MONITOR_PID_BEFORE="$(monitor_child_pid)"
[[ -n "$MONITOR_PID_BEFORE" ]] || journey_fail "no running monitor process found"

# The incident: with the task in flight, the next release of the
# backstage-health lock fails.
fakes_fail_rename_of "$HEALTH_LOCK" 1
release_failed() { [[ "$(fakes_rename_fault_hits "$HEALTH_LOCK")" -ge 1 ]]; }
journey_wait_until "$ISSUE" 5 "a monitor pass failed to release the backstage-health lock" release_failed
FAILED_TICK="$(journey_tick)"
FAILED_HOLDER="$(awk -F '\t' -v path="$HEALTH_LOCK" '$1 == path { print $3; exit }' "$FAKE_RENAME_FAULT_DIR/hits.log")"
journey_log "lock release failed in pid $FAILED_HOLDER at tick $FAILED_TICK (monitor pid $MONITOR_PID_BEFORE)"

# Health is written again by a later pass: the failed release did not leave the
# lock held, and a monitor is running to write it.
health_written_after_failure() {
  (( $(journey_tick) >= FAILED_TICK + 2 )) || return 1
  [[ ! -e "$HEALTH_LOCK" ]] || return 1
  jq -e '.services.monitor.status == "healthy"' "$HEALTH_FILE" >/dev/null 2>&1 || return 1
  local before after
  before="$(monitor_heartbeat)"
  sleep 1.2
  after="$(monitor_heartbeat)"
  [[ -n "$after" && "$after" != "$before" ]]
}
journey_wait_until "$ISSUE" 10 "monitor health is written again after the failed release" health_written_after_failure
MONITOR_PID_AFTER="$(monitor_child_pid)"

# The task in flight keeps moving, all the way to merged and reaped.
journey_wait_until "$ISSUE" 10 "coding launched"         phase_is coding
journey_wait_until "$ISSUE" 8  "review launched"         phase_is review
journey_wait_until "$ISSUE" 15 "PR merged by tend"       journey_pr_merged
journey_wait_until "$ISSUE" 8  "task reaped after merge" journey_task_reaped "$ISSUE"

echo ""
echo "assertions:"
journey_assert "the failed release happened in the monitor process" \
  test "$FAILED_HOLDER" = "$MONITOR_PID_BEFORE"
journey_assert "exactly the one armed release failed" \
  test "$(fakes_rename_fault_hits "$HEALTH_LOCK")" = "1"
journey_assert "the monitor survived the failed release (same process)" \
  test -n "$MONITOR_PID_AFTER" -a "$MONITOR_PID_AFTER" = "$MONITOR_PID_BEFORE"
journey_assert "the supervisor never had to restart the monitor" \
  test ! -e "$STATE_DIR/.retry-monitor-process-restart-count"
journey_assert "monitor health ends healthy" \
  journey_jq_true '.services.monitor.status == "healthy"' "$HEALTH_FILE"
journey_assert "no backstage-health lock is left held" test ! -e "$HEALTH_LOCK"
journey_assert_landed "$ISSUE"

journey_finish
