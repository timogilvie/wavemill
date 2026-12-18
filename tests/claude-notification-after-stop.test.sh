#!/usr/bin/env bash
# REQ-F5 (HOK-3690): a Notification from the same session as a completed Stop
# must not revive the settled turn. This test covers the four cases from the
# plan:
#
#   C1  Stop→Notification same session: final state stays idle.
#   C2  Notification without prior Stop: writes waiting.
#   C3  Stop→approval_request Notification same session: writes approval-needed
#       (approval overrides idle; agent is explicitly asking the operator).
#   C4  Stop from session A, then Notification from session B: writes waiting
#       (different session = different turn; not suppressed).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
HOOK_SCRIPT="$REPO_DIR/shared/hooks/claude-status-hook.sh"

PASS=0
FAIL=0

pass() { echo "  PASS  $1"; PASS=$((PASS + 1)); }
fail() { echo "  FAIL  $1"; FAIL=$((FAIL + 1)); }

if ! command -v jq >/dev/null 2>&1; then
  echo "jq not available; skipping claude-notification-after-stop tests" >&2
  exit 0
fi

if [[ ! -f "$HOOK_SCRIPT" ]]; then
  echo "FAIL: claude-status-hook.sh missing at $HOOK_SCRIPT" >&2
  exit 1
fi

# Run the hook with a JSON payload piped to stdin.
run_hook() {
  local hook_file="$1"
  local json_payload="$2"
  WAVEMILL_SESSION="$TEST_SESSION" \
  WAVEMILL_ISSUE="$TEST_ISSUE" \
  WAVEMILL_DASHBOARD_PID="" \
  WAVEMILL_MONITOR_PID="" \
    bash "$HOOK_SCRIPT" <<<"$json_payload" 2>/dev/null || true
}

TEST_TMP="$(mktemp -d)"
trap 'rm -rf "$TEST_TMP"' EXIT

TEST_SESSION="notification-test-$$"
TEST_ISSUE="TST-$$"

echo "=== C1 — Stop then Notification from same session: stays idle ==="
HOOK_FILE="/tmp/wavemill-${TEST_SESSION}-${TEST_ISSUE}.hook"
rm -f "$HOOK_FILE"
# First: Stop event from session A.
run_hook "$HOOK_FILE" "$(jq -cn \
  --arg session "sess-abc" \
  '{hook_event_name:"Stop", session_id:$session}')"
# Verify it wrote idle.
state_after_stop="$(jq -r '.state // "missing"' "$HOOK_FILE" 2>/dev/null)"
if [[ "$state_after_stop" != "idle" ]]; then
  fail "C1 precondition: Stop should write idle (got $state_after_stop)"
else
  # Now: Notification from the same session (no notification_type = plain idle).
  run_hook "$HOOK_FILE" "$(jq -cn \
    --arg session "sess-abc" \
    '{hook_event_name:"Notification", session_id:$session, message:"Agent finished"}')"
  state_after_notif="$(jq -r '.state // "missing"' "$HOOK_FILE" 2>/dev/null)"
  if [[ "$state_after_notif" == "idle" ]]; then
    pass "Stop→Notification same session: state remains idle (not revived to waiting)"
  else
    fail "Stop→Notification same session: expected idle, got $state_after_notif"
  fi
fi
rm -f "$HOOK_FILE"

echo ""
echo "=== C2 — Notification without prior Stop: writes waiting ==="
HOOK_FILE="/tmp/wavemill-${TEST_SESSION}-${TEST_ISSUE}.hook"
rm -f "$HOOK_FILE"
run_hook "$HOOK_FILE" "$(jq -cn \
  --arg session "sess-xyz" \
  '{hook_event_name:"Notification", session_id:$session, message:"Awaiting input"}')"
state="$(jq -r '.state // "missing"' "$HOOK_FILE" 2>/dev/null)"
if [[ "$state" == "waiting" ]]; then
  pass "Notification without prior Stop writes waiting"
else
  fail "Notification without prior Stop: expected waiting, got $state"
fi
rm -f "$HOOK_FILE"

echo ""
echo "=== C3 — Stop then approval_request Notification: writes approval-needed ==="
HOOK_FILE="/tmp/wavemill-${TEST_SESSION}-${TEST_ISSUE}.hook"
rm -f "$HOOK_FILE"
# Stop from session B.
run_hook "$HOOK_FILE" "$(jq -cn \
  --arg session "sess-def" \
  '{hook_event_name:"Stop", session_id:$session}')"
# Approval request Notification from same session.
run_hook "$HOOK_FILE" "$(jq -cn \
  --arg session "sess-def" \
  '{hook_event_name:"Notification", session_id:$session, notification_type:"approval_request",
    message:"Requesting permission for file write"}')"
state="$(jq -r '.state // "missing"' "$HOOK_FILE" 2>/dev/null)"
if [[ "$state" == "approval-needed" ]]; then
  pass "Stop→approval_request Notification: writes approval-needed (approval overrides idle)"
else
  fail "Stop→approval_request Notification: expected approval-needed, got $state"
fi
rm -f "$HOOK_FILE"

echo ""
echo "=== C4 — Stop from session A, Notification from session B: writes waiting ==="
HOOK_FILE="/tmp/wavemill-${TEST_SESSION}-${TEST_ISSUE}.hook"
rm -f "$HOOK_FILE"
# Stop from session A.
run_hook "$HOOK_FILE" "$(jq -cn \
  --arg session "sess-first" \
  '{hook_event_name:"Stop", session_id:$session}')"
# Notification from session B (different turn).
run_hook "$HOOK_FILE" "$(jq -cn \
  --arg session "sess-second" \
  '{hook_event_name:"Notification", session_id:$session, message:"Different agent wants input"}')"
state="$(jq -r '.state // "missing"' "$HOOK_FILE" 2>/dev/null)"
if [[ "$state" == "waiting" ]]; then
  pass "Stop from session A, Notification from session B: writes waiting (not suppressed)"
else
  fail "Cross-session notification: expected waiting, got $state"
fi
rm -f "$HOOK_FILE"

echo ""
echo "--- Results: $PASS passed, $FAIL failed ---"

if (( FAIL > 0 )); then
  exit 1
fi
