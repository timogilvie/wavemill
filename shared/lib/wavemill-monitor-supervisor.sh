#!/usr/bin/env bash
set -Eeuo pipefail

session="${1:?session required}"
monitor_script="${2:?monitor script required}"
monitor_env="${3:?monitor env required}"
lib_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

source "$monitor_env"
source "$lib_dir/bounded-retry.sh"
source "$lib_dir/transient-marker.sh"
source "$lib_dir/operator-escalation.sh"
source "$lib_dir/wavemill-common.sh"

bucket="monitor-process-restart"
identity="${session}:${WAVEMILL_RUN_EPOCH:-unknown}"
retry_limit=3
health_file="${STATE_DIR}/backstage-health.json"
monitor_pid=""

# Ask the monitor to stop, and kill it if it has not exited after 5 s (the
# bound journey_stop_monitor gives it in the harness). An unbounded wait here
# hangs whoever waits on this supervisor when the monitor ignores TERM. This
# runs in a trap handler, where `return` without a status reports the status of
# the command the trap interrupted, so liveness is not polled through a helper:
# a timer subshell does the kill, and `wait` ends as soon as the monitor exits.
stop_monitor_child() {
  [[ -n "$monitor_pid" ]] || return 0
  local timer
  kill -TERM "$monitor_pid" >/dev/null 2>&1 || true
  (
    pid="$monitor_pid"
    sleep 5 &
    trap 'kill "$!" 2>/dev/null; exit 0' TERM
    wait "$!"
    kill -KILL "$pid" >/dev/null 2>&1 || true
  ) >/dev/null 2>&1 &
  timer=$!
  wait "$monitor_pid" 2>/dev/null || true
  kill -TERM "$timer" >/dev/null 2>&1 || true
  wait "$timer" 2>/dev/null || true
}

# A requested control-pane shutdown must not be interpreted as the child
# exiting unexpectedly.  In particular, `wait` is interrupted by TERM/INT;
# without exiting from that trap the loop below observes 143 and restarts the
# monitor after its operator asked it to stop.
handle_shutdown() {
  stop_monitor_child
  trap - EXIT INT TERM
  exit 0
}
trap stop_monitor_child EXIT
trap handle_shutdown INT TERM

publish_health() {
  local status="$1" detail="$2" count="${3:-0}"
  wavemill_write_backstage_service_health "$health_file" monitor "$status" "$detail" "$count" "" "$$" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" 1 || true
}

# The restart budget belongs to one mill run. A new run is changed input, so
# the shared helper drops whatever an earlier run counted or exhausted.
bounded_retry_reset_if_new_key "$STATE_DIR" "$bucket" "$identity"

while :; do
  publish_health healthy "monitor loop is running" "$(bounded_retry_count "$STATE_DIR" "$bucket")"
  set +e
  # The production bundle is launched through bash and the checked-in script
  # is intentionally not executable, so preserve that launch contract here.
  bash "$monitor_script" "$monitor_env" </dev/null &
  monitor_pid=$!
  wait "$monitor_pid"
  monitor_rc=$?
  monitor_pid=""
  set -e

  # A clean exit is the monitor's intentional quit path (or completed session).
  if (( monitor_rc == 0 )); then
    # A monitor that survived a supervised relaunch has recovered, so make a
    # later, independent monitor failure eligible for the full retry budget.
    bounded_retry_clear "$STATE_DIR" "$bucket"
    publish_health healthy "monitor exited cleanly" 0
    exit 0
  fi

  detail="monitor exited unexpectedly with status ${monitor_rc}; supervising restart"
  publish_health stale-monitor "$detail" "$(bounded_retry_count "$STATE_DIR" "$bucket")"
  # Admission belongs immediately before every relaunch.  In particular, a
  # backoff must re-check the shared gate after sleeping; otherwise the next
  # loop pass would launch an uncounted monitor process.
  while :; do
    gate="$(bounded_retry_gate "$STATE_DIR" "$bucket" "$identity" "$retry_limit")"
    case "$gate" in
      proceed)
        attempt="$(bounded_retry_increment "$STATE_DIR" "$bucket" "$identity")"
        printf 'Monitor supervisor: %s (attempt %s/%s)\n' "$detail" "$attempt" "$retry_limit" >&2
        break
        ;;
      backoff)
        # Keep the sleep calculation aligned with bounded_retry_gate's
        # bucket-specific configuration.  Calling the calculator without these
        # resolved values would silently fall back to the global defaults.
        base="$(_bounded_retry_resolve_base "$bucket")"
        cap="$(_bounded_retry_resolve_cap "$bucket")"
        delay="$(bounded_retry_backoff_seconds "$(bounded_retry_count "$STATE_DIR" "$bucket")" "$base" "$cap")"
        sleep "$delay"
        ;;
      exhausted|exhausted-quiet)
        if [[ "$gate" == "exhausted" ]]; then
          bounded_retry_mark_exhausted "$STATE_DIR" "$bucket" "$detail" || true
          escalate_operator_attention "$STATE_DIR" exhausted "$bucket" \
            "Monitor restart attempts exhausted for ${session}: ${detail}" || true
        fi
        publish_health needs-user "monitor is not running; bounded restart attempts exhausted" "$retry_limit"
        exit "$monitor_rc"
        ;;
    esac
  done
done
