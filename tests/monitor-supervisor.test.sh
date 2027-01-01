#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

STATE_DIR="$TMP_DIR/state"
mkdir -p "$STATE_DIR" "$TMP_DIR/repo"
git -C "$STATE_DIR" init -q
git -C "$STATE_DIR" config user.email "supervisor-test@example.invalid"
git -C "$STATE_DIR" config user.name "Supervisor test"
touch "$STATE_DIR/.gitkeep"
git -C "$STATE_DIR" add .gitkeep
git -C "$STATE_DIR" commit -qm "test state root"
INCIDENT_FIXTURE="$REPO_DIR/tests/fixtures/incident-replay/real/hok3526-monitor-lock-release.json"
cat > "$TMP_DIR/monitor.env" <<EOF
SESSION=supervisor-test
WAVEMILL_RUN_EPOCH=20261201T120000Z
STATE_DIR=$STATE_DIR
REPO_DIR=$TMP_DIR/repo
EOF
cat > "$TMP_DIR/monitor.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
count_file="$(dirname "$0")/monitor-count"
count=0
[[ ! -f "$count_file" ]] || count="$(cat "$count_file")"
count=$((count + 1))
printf '%s\n' "$count" > "$count_file"
(( count != 1 )) || exit 17
exit 0
EOF
chmod +x "$TMP_DIR/monitor.sh"

supervisor_output="$(WAVEMILL_RETRY_BACKOFF_MONITOR_PROCESS_RESTART_BASE_SECONDS=0 \
WAVEMILL_RETRY_BACKOFF_MONITOR_PROCESS_RESTART_CAP_SECONDS=0 \
bash "$REPO_DIR/shared/lib/wavemill-monitor-supervisor.sh" \
  supervisor-test "$TMP_DIR/monitor.sh" "$TMP_DIR/monitor.env" 2>&1)"
[[ "$supervisor_output" == *"attempt 1/3"* ]] || {
  echo "FAIL: supervisor retry was not recorded through bounded_retry" >&2
  exit 1
}

[[ "$(cat "$TMP_DIR/monitor-count")" == "2" ]] || {
  echo "FAIL: supervisor did not restart once after an abnormal exit" >&2
  exit 1
}
# A clean monitor exit verifies recovery, replenishing the shared retry budget
# for any later independent monitor failure in the same mill run.
[[ ! -e "$STATE_DIR/.retry-monitor-process-restart-count" ]] || {
  echo "FAIL: the supervised restart budget was not cleared after recovery" >&2
  exit 1
}
[[ "$(jq -r '.services.monitor.status' "$STATE_DIR/backstage-health.json")" == "healthy" ]] || {
  echo "FAIL: clean monitor exit did not leave healthy service status" >&2
  exit 1
}

# HOK-3526 replay: drive the recorded lock-release failure through the real
# backstage-health writer.  Its best-effort boundary must let the monitor poll
# complete, so the supervisor does not need to relaunch it.
cat > "$TMP_DIR/lock-release-monitor.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
source "$REPLAY_REPO/shared/lib/wavemill-common.sh"
fixture="$INCIDENT_FIXTURE"
count_file="$(dirname "$0")/lock-release-monitor-count"
count=0
[[ ! -f "$count_file" ]] || count="$(cat "$count_file")"
count=$((count + 1))
printf '%s\n' "$count" > "$count_file"
detail="$(jq -r '.failure.detail' "$fixture")"
recorded_status="$(jq -r '.incident.metadata.monitorExitStatus' "$fixture")"
lock_name="$(jq -r '.incident.metadata.lockPath | split("/") | last' "$fixture")"
[[ "$detail" == *"$lock_name"* && "$recorded_status" == "1" ]] || exit 2
state_mutate() {
  mkdir -p "${1}.lock"
  printf '{"pid":123,"purpose":"incident-replay"}\n' > "${1}.lock/owner.json"
  printf 'state_mutate: failed to release lock: %s\n' "${1}.lock" >&2
  return "$recorded_status"
}
wavemill_write_backstage_service_health "$(dirname "$count_file")/backstage-health.json" monitor healthy "$detail" 0 "" "123" "2026-11-28T17:27:37Z" 1
printf 'monitor poll completed after lock-release failure\n'
EOF
chmod +x "$TMP_DIR/lock-release-monitor.sh"
lock_release_output="$(REPLAY_REPO="$REPO_DIR" INCIDENT_FIXTURE="$INCIDENT_FIXTURE" \
WAVEMILL_RETRY_BACKOFF_MONITOR_PROCESS_RESTART_BASE_SECONDS=0 \
WAVEMILL_RETRY_BACKOFF_MONITOR_PROCESS_RESTART_CAP_SECONDS=0 \
bash "$REPO_DIR/shared/lib/wavemill-monitor-supervisor.sh" \
  supervisor-test "$TMP_DIR/lock-release-monitor.sh" "$TMP_DIR/monitor.env" 2>&1)"
[[ "$(cat "$TMP_DIR/lock-release-monitor-count")" == "1" ]] || {
  echo "FAIL: failed lock-release health write restarted the monitor" >&2
  exit 1
}
[[ "$lock_release_output" == *"Backstage monitor health write failed (non-critical)"* ]] || {
  echo "FAIL: failed lock-release health write was not contained" >&2
  exit 1
}
[[ "$lock_release_output" == *"monitor poll completed after lock-release failure"* ]] || {
  echo "FAIL: monitor did not continue after the fixture failure" >&2
  exit 1
}

# Bounded recovery must become visible to an operator rather than respawning
# forever.  This uses the real escalation seam and asserts its durable marker.
# It is a new mill run (new run epoch), so it has the full default budget of
# three supervised restarts available.
sed 's/^WAVEMILL_RUN_EPOCH=.*/WAVEMILL_RUN_EPOCH=20261202T080000Z/' "$TMP_DIR/monitor.env" > "$TMP_DIR/next-run.env"
cat > "$TMP_DIR/always-fail-monitor.sh" <<'EOF'
#!/usr/bin/env bash
count_file="$(dirname "$0")/always-fail-monitor-count"
count=0
[[ ! -f "$count_file" ]] || count="$(cat "$count_file")"
printf '%s\n' "$((count + 1))" > "$count_file"
exit 23
EOF
chmod +x "$TMP_DIR/always-fail-monitor.sh"
set +e
exhaustion_output="$(WAVEMILL_RETRY_BACKOFF_MONITOR_PROCESS_RESTART_BASE_SECONDS=1 \
WAVEMILL_RETRY_BACKOFF_MONITOR_PROCESS_RESTART_CAP_SECONDS=1 \
bash "$REPO_DIR/shared/lib/wavemill-monitor-supervisor.sh" \
  supervisor-test "$TMP_DIR/always-fail-monitor.sh" "$TMP_DIR/next-run.env" 2>&1)"
exhaustion_rc=$?
set -e
[[ "$exhaustion_rc" == "23" ]] || {
  echo "FAIL: exhausted supervisor returned $exhaustion_rc, expected 23" >&2
  exit 1
}
[[ "$(cat "$TMP_DIR/always-fail-monitor-count")" == "4" ]] || {
  echo "FAIL: a new run did not get exactly its own three supervised restarts" >&2
  exit 1
}
[[ -f "$STATE_DIR/.retry-monitor-process-restart-exhausted" ]] || {
  echo "FAIL: retry exhaustion marker was not written" >&2
  exit 1
}
[[ "$(jq -r '.services.monitor.status' "$STATE_DIR/backstage-health.json")" == "needs-user" ]] || {
  echo "FAIL: exhausted monitor was not published as needing operator attention" >&2
  exit 1
}
[[ "$(jq -r '.detail.escalationBasis' "$STATE_DIR/.needs-attention")" == "exhausted:monitor-process-restart" ]] || {
  echo "FAIL: operator escalation marker was not written on retry exhaustion" >&2
  exit 1
}

# A TERM sent while the supervisor waits for its monitor is an operator
# shutdown, not a monitor failure.  It must stop both processes rather than
# re-entering the restart loop with wait's interrupted status.
cat > "$TMP_DIR/waiting-monitor.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
count_file="$(dirname "$0")/waiting-monitor-count"
printf 'started\n' >> "$count_file"
while :; do sleep 1; done
EOF
chmod +x "$TMP_DIR/waiting-monitor.sh"

WAVEMILL_RETRY_BACKOFF_MONITOR_PROCESS_RESTART_BASE_SECONDS=0 \
WAVEMILL_RETRY_BACKOFF_MONITOR_PROCESS_RESTART_CAP_SECONDS=0 \
bash "$REPO_DIR/shared/lib/wavemill-monitor-supervisor.sh" \
  supervisor-test "$TMP_DIR/waiting-monitor.sh" "$TMP_DIR/monitor.env" >/dev/null 2>&1 &
shutdown_supervisor_pid=$!
for _ in {1..50}; do
  [[ -s "$TMP_DIR/waiting-monitor-count" ]] && break
  sleep 0.02
done
[[ -s "$TMP_DIR/waiting-monitor-count" ]] || {
  echo "FAIL: shutdown monitor did not start" >&2
  exit 1
}
kill -TERM "$shutdown_supervisor_pid"
wait "$shutdown_supervisor_pid" || {
  echo "FAIL: supervisor did not exit cleanly after TERM" >&2
  exit 1
}
[[ "$(wc -l < "$TMP_DIR/waiting-monitor-count" | tr -d ' ')" == "1" ]] || {
  echo "FAIL: supervisor restarted monitor after requested shutdown" >&2
  exit 1
}
# A monitor that swallows TERM (the 2026-12-23 hang: its trap returned instead
# of exiting) must not hold the supervisor, or whoever waits on it, forever.
cat > "$TMP_DIR/stubborn-monitor.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'started\n' >> "$(dirname "$0")/stubborn-monitor-count"
trap ':' TERM
while :; do sleep 0.2; done
EOF
chmod +x "$TMP_DIR/stubborn-monitor.sh"
WAVEMILL_RETRY_BACKOFF_MONITOR_PROCESS_RESTART_BASE_SECONDS=0 \
WAVEMILL_RETRY_BACKOFF_MONITOR_PROCESS_RESTART_CAP_SECONDS=0 \
bash "$REPO_DIR/shared/lib/wavemill-monitor-supervisor.sh" \
  supervisor-test "$TMP_DIR/stubborn-monitor.sh" "$TMP_DIR/monitor.env" >/dev/null 2>&1 &
stubborn_supervisor_pid=$!
for _ in {1..100}; do
  [[ -s "$TMP_DIR/stubborn-monitor-count" ]] && break
  sleep 0.05
done
[[ -s "$TMP_DIR/stubborn-monitor-count" ]] || {
  echo "FAIL: stubborn monitor did not start" >&2
  exit 1
}
sleep 0.3
kill -TERM "$stubborn_supervisor_pid"
for _ in {1..160}; do
  kill -0 "$stubborn_supervisor_pid" 2>/dev/null || break
  sleep 0.1
done
if kill -0 "$stubborn_supervisor_pid" 2>/dev/null; then
  kill -KILL "$stubborn_supervisor_pid" 2>/dev/null || true
  echo "FAIL: supervisor still running 16s after TERM with a monitor that ignores it" >&2
  exit 1
fi
wait "$stubborn_supervisor_pid" 2>/dev/null || true
[[ "$(wc -l < "$TMP_DIR/stubborn-monitor-count" | tr -d ' ')" == "1" ]] || {
  echo "FAIL: supervisor restarted the stubborn monitor after requested shutdown" >&2
  exit 1
}

echo "monitor supervisor recovery test passed"
