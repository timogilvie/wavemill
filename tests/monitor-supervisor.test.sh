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
[[ ! -e "$STATE_DIR/.retry-monitor-process-restart-count" ]] || {
  echo "FAIL: clean monitor recovery did not clear its bounded retry state" >&2
  exit 1
}
[[ "$(jq -r '.services.monitor.status' "$STATE_DIR/backstage-health.json")" == "healthy" ]] || {
  echo "FAIL: clean monitor exit did not leave healthy service status" >&2
  exit 1
}

# HOK-3526 replay: the recorded failed backstage-health lock release exits a
# monitor process.  The next supervised poll must run to completion without
# operator intervention.  This test is absent on the base (which has no
# supervisor), so it demonstrates the incident's failing and repaired paths.
lock_release_detail="$(jq -r '.failure.detail' "$INCIDENT_FIXTURE")"
[[ "$lock_release_detail" == *"backstage-health.json.lock"* ]] || {
  echo "FAIL: HOK-3526 fixture does not describe the recorded lock release" >&2
  exit 1
}
cat > "$TMP_DIR/lock-release-monitor.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
count_file="$(dirname "$0")/lock-release-monitor-count"
count=0
[[ ! -f "$count_file" ]] || count="$(cat "$count_file")"
count=$((count + 1))
printf '%s\n' "$count" > "$count_file"
if (( count == 1 )); then
  printf 'state_mutate: failed to release lock: %s/backstage-health.json.lock\n' "$(dirname "$count_file")" >&2
  exit 1
fi
printf 'monitor poll completed after lock-release failure\n'
EOF
chmod +x "$TMP_DIR/lock-release-monitor.sh"
lock_release_output="$(WAVEMILL_RETRY_BACKOFF_MONITOR_PROCESS_RESTART_BASE_SECONDS=0 \
WAVEMILL_RETRY_BACKOFF_MONITOR_PROCESS_RESTART_CAP_SECONDS=0 \
bash "$REPO_DIR/shared/lib/wavemill-monitor-supervisor.sh" \
  supervisor-test "$TMP_DIR/lock-release-monitor.sh" "$TMP_DIR/monitor.env" 2>&1)"
[[ "$(cat "$TMP_DIR/lock-release-monitor-count")" == "2" ]] || {
  echo "FAIL: failed lock-release monitor was not restarted" >&2
  exit 1
}
[[ "$lock_release_output" == *"monitor exited unexpectedly with status 1"* ]] || {
  echo "FAIL: failed lock-release monitor exit was not supervised" >&2
  exit 1
}

# Bounded recovery must become visible to an operator rather than respawning
# forever.  This uses the real escalation seam and asserts its durable marker.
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
exhaustion_output="$(WAVEMILL_MONITOR_RESTART_LIMIT=2 \
WAVEMILL_RETRY_BACKOFF_MONITOR_PROCESS_RESTART_BASE_SECONDS=1 \
WAVEMILL_RETRY_BACKOFF_MONITOR_PROCESS_RESTART_CAP_SECONDS=1 \
bash "$REPO_DIR/shared/lib/wavemill-monitor-supervisor.sh" \
  supervisor-test "$TMP_DIR/always-fail-monitor.sh" "$TMP_DIR/monitor.env" 2>&1)"
exhaustion_rc=$?
set -e
[[ "$exhaustion_rc" == "23" ]] || {
  echo "FAIL: exhausted supervisor returned $exhaustion_rc, expected 23" >&2
  exit 1
}
[[ "$(cat "$TMP_DIR/always-fail-monitor-count")" == "3" ]] || {
  echo "FAIL: retry limit 2 launched more than two supervised restarts" >&2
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
echo "monitor supervisor recovery test passed"
