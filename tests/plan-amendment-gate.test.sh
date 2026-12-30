#!/usr/bin/env bash
# HOK-3781: plan amendment process (proposal, application, binding, approval)
# Sources the REAL monitor (WAVEMILL_MONITOR_SOURCE_ONLY=1) and drives
# plan_amendment_process against real feature-dir artifacts.
# Stubbed edges: logging, plan-auto-approval tool, and plan_packet_check_binding.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
TMP="$(mktemp -d -t wavemill-plan-amendment-XXXXXX)"
TMP="$(cd "$TMP" && pwd -P)"
SESSION="pam$$"
trap 'rm -rf "$TMP"; rm -f /tmp/wavemill-'"$SESSION"'-* 2>/dev/null || true' EXIT

PASS=0
FAIL=0
pass() { echo "  PASS  $1"; PASS=$((PASS + 1)); }
fail() { echo "  FAIL  $1"; FAIL=$((FAIL + 1)); }
check_eq() {
  local name="$1" actual="$2" expected="$3"
  if [[ "$actual" == "$expected" ]]; then
    pass "$name"
  else
    echo "    expected: $expected"
    echo "    actual:   $actual"
    fail "$name"
  fi
}
check_file_exists() {
  if [[ -f "$1" ]]; then
    pass "$2"
  else
    fail "$2: missing $1"
  fi
}

echo "=== plan amendment gate (HOK-3781) ==="

mkdir -p "$TMP/repo" "$TMP/state"
cat > "$TMP/env.sh" <<ENV
SESSION="$SESSION"
STATE_DIR="$TMP/state"
REPO_DIR="$TMP/repo"
WAVEMILL_INSTALL_DIR="$REPO_DIR"
WAVEMILL_LIB_DIR="$REPO_DIR/shared/lib"
BASE_BRANCH=main
PLAN_AUTO_APPROVAL_TIMEOUT_SECONDS=5
ENV

export WAVEMILL_MONITOR_SOURCE_ONLY=1
# shellcheck source=../shared/lib/wavemill-monitor.sh
source "$REPO_DIR/shared/lib/wavemill-monitor.sh" "$TMP/env.sh" >/dev/null 2>&1
set +e +E
trap - ERR
set -uo pipefail
SESSION="$SESSION"
REPO_DIR="$TMP/repo"

# ── stubs ──────────────────────────────────────────────────────────────
LOG_OUT=""
log() { LOG_OUT+="$*"$'\n'; }
log_warn() { LOG_OUT+="WARN $*"$'\n'; }
set_window_attention_state() { return 0; }
plan_packet_recorded_source() { [[ -f "$1/.plan-packet-hash" ]] && echo "preparation" || echo ""; }
plan_packet_recorded_approver() { echo ""; }
plan_packet_recorded_reapproval_reason() { echo "test reason"; }
plan_packet_clear_reapproval_reason() { return 0; }
plan_packet_record_approval() { echo '{"approver":"'$3'"}' > "$1/.plan-approved"; return 0; }
plan_packet_record_binding() { echo '{"source":"'$2'"}' > "$1/.plan-packet-hash"; return 0; }
plan_packet_check_binding() { echo "match"; return 0; }
plan_packet_set_reapproval_reason() {
  jq -n --arg reason "$2" '{reason: $reason}' > "$1/.plan-amendment-reason"
  return 0
}

# Test 1: proposal present, applied, binding recorded
echo "Test 1: proposal present, applied, binding recorded"
FEATURE_DIR="$TMP/feature1"
mkdir -p "$FEATURE_DIR"
cat > "$FEATURE_DIR/.plan-amendment-proposal.json" <<'PROPOSAL'
{"paths":["tools/foo.ts","shared/lib/bar.ts"],"reason":"needed for auth","proposedAt":"2026-12-30T12:00:00Z"}
PROPOSAL

npx tsx "$REPO_DIR/tools/apply-plan-amendment.ts" --feature-dir "$FEATURE_DIR" >/dev/null 2>&1 || true
plan_amendment_process "test-issue" "$FEATURE_DIR" "test-win" >/dev/null 2>&1

[[ ! -f "$FEATURE_DIR/.plan-amendment-proposal.json" ]] && pass "proposal archived" || fail "proposal archived"
[[ -f "$FEATURE_DIR/.plan-packet-hash" ]] && pass "binding recorded" || fail "binding recorded"
[[ -f "$FEATURE_DIR/.plan-amended-reason" || -f "$FEATURE_DIR/.plan-amendment-reason" ]] && pass "reapproval reason set" || fail "reapproval reason set"

# Test 2: .plan-amendment-approved marker touched, approval recorded
echo "Test 2: .plan-amendment-approved marker touched, approval recorded"
FEATURE_DIR="$TMP/feature2"
mkdir -p "$FEATURE_DIR"
touch "$FEATURE_DIR/.plan-amendment-approved"
plan_amendment_process "test-issue" "$FEATURE_DIR" "test-win" >/dev/null 2>&1

[[ ! -f "$FEATURE_DIR/.plan-amendment-approved" ]] && pass "marker removed" || fail "marker removed"
[[ -f "$FEATURE_DIR/.plan-approved" ]] && pass "human approval recorded" || fail "human approval recorded"

# Test 3: no pending proposal, no pending approval -> returns 0
echo "Test 3: no pending proposal, no pending approval -> returns 0"
FEATURE_DIR="$TMP/feature3"
mkdir -p "$FEATURE_DIR"
plan_packet_record_binding "$FEATURE_DIR" "approval"
plan_amendment_process "test-issue" "$FEATURE_DIR" "test-win" && pass "returns 0 when nothing pending" || fail "returns 0 when nothing pending"

echo ""
echo "=== Results: $PASS pass, $FAIL fail ==="
[[ "$FAIL" -eq 0 ]] && exit 0 || exit 1
