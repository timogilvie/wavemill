#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

STATE_DIR="$TMP_DIR/state"
mkdir -p "$STATE_DIR" "$TMP_DIR/repo"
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
echo "monitor supervisor recovery test passed"
