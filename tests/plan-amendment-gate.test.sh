#!/usr/bin/env bash
# HOK-3781: plan amendment process (proposal, application, binding, approval,
# decline, and voided-outside-the-seam detection).
# Sources the REAL monitor (WAVEMILL_MONITOR_SOURCE_ONLY=1) and drives
# plan_amendment_process against real feature-dir artifacts. wavemill_run_tool
# is stubbed (same technique as tests/plan-auto-approval-gate.test.sh) so the
# apply-plan-amendment.ts / plan-auto-approval.ts tools never actually run;
# only the shell orchestration around their JSON output is under test here —
# applyPlanAmendment itself is unit-tested in shared/lib/plan-amendment.test.ts.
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
check_contains() {
  local name="$1" haystack="$2" needle="$3"
  if [[ "$haystack" == *"$needle"* ]]; then pass "$name"; else echo "    missing: $needle"; echo "    in: ${haystack:0:400}"; fail "$name"; fi
}

echo "=== plan amendment gate (HOK-3781) ==="

mkdir -p "$TMP/repo" "$TMP/worktrees" "$TMP/state"
cat > "$TMP/env.sh" <<ENV
SESSION="$SESSION"
STATE_DIR="$TMP/state"
STATE_FILE="$TMP/state/workflow-state.json"
REPO_DIR="$TMP/repo"
WAVEMILL_INSTALL_DIR="$REPO_DIR"
TOOLS_DIR="$REPO_DIR/tools"
LIB_DIR="$REPO_DIR/shared/lib"
WAVEMILL_LIB_DIR="$REPO_DIR/shared/lib"
WORKTREE_ROOT="$TMP/worktrees"
BASE_BRANCH=main
POLL_SECONDS=10
MAX_PARALLEL=1
API_TIMEOUT=5
DRY_RUN=false
TASKS_FILE="$TMP/tasks.txt"
PLAN_AUTO_APPROVAL_TIMEOUT_SECONDS=5
ENV
: > "$TMP/tasks.txt"
printf '{"tasks":{}}\n' > "$TMP/state/workflow-state.json"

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

ATTENTION_CALLS=""
set_window_attention_state() { ATTENTION_CALLS+="$2"$'\n'; return 0; }

plan_packet_recorded_source() { [[ -f "$1/.plan-packet-hash" ]] && jq -r '.source // ""' "$1/.plan-packet-hash" 2>/dev/null || echo ""; }
plan_packet_recorded_approver() { [[ -f "$1/.plan-packet-hash" ]] && jq -r '.approver // ""' "$1/.plan-packet-hash" 2>/dev/null || echo ""; }
plan_packet_reapproval_reason() { cat "$1/.plan-reapproval-reason" 2>/dev/null || true; }
plan_packet_clear_reapproval_reason() { rm -f "$1/.plan-reapproval-reason"; return 0; }
plan_packet_record_approval() { jq -n --arg approver "$2" '{approver: $approver}' > "$1/.plan-approved"; return 0; }
plan_packet_record_binding() { jq -n --arg source "$2" '{source: $source, approver: ""}' > "$1/.plan-packet-hash"; return 0; }
plan_packet_check_binding() { echo "${STUB_BINDING_STATUS:-match}"; return 0; }
plan_packet_set_reapproval_reason() { printf '%s\n' "$2" > "$1/.plan-reapproval-reason"; return 0; }

TOOL_CALLS="$TMP/tool-calls.log"
: > "$TOOL_CALLS"
APPLY_TOOL_REPLY=""
AUTO_APPROVAL_TOOL_REPLY=""
wavemill_run_tool() {
  printf '%s\n' "$*" >> "$TOOL_CALLS"
  # maybe_auto_approve_plan_amendment resolves the tool to a full path via
  # wavemill_tool_path before calling wavemill_run_tool; match by basename.
  case "$1" in
    *apply-plan-amendment.ts) printf '%s\n' "$APPLY_TOOL_REPLY" ;;
    *plan-auto-approval.ts) printf '%s\n' "$AUTO_APPROVAL_TOOL_REPLY" ;;
    *) return 1 ;;
  esac
}

# Test 1: proposal present, applied, binding recorded, reapproval reason set
echo "Test 1: proposal present, applied, binding recorded, reapproval reason set"
FEATURE_DIR="$TMP/feature1"
mkdir -p "$FEATURE_DIR"
cat > "$FEATURE_DIR/.plan-amendment-proposal.json" <<'PROPOSAL'
{"paths":["tools/foo.ts","shared/lib/bar.ts"],"reason":"needed for auth","proposedAt":"2026-12-30T12:00:00Z"}
PROPOSAL
APPLY_TOOL_REPLY='{"applied":true,"paths":["tools/foo.ts","shared/lib/bar.ts"],"reason":"needed for auth"}'
AUTO_APPROVAL_TOOL_REPLY='{"approve":false,"reason":"risk_high"}'
# plan_amendment_process applies the proposal (Step 2) and falls through to
# auto-approval (Step 3) within this single call; the stub tool stands in for
# applyPlanAmendment, which is unit-tested on its own in plan-amendment.test.ts.
plan_amendment_process "test-issue" "$FEATURE_DIR" "test-win" >/dev/null 2>&1

[[ -f "$FEATURE_DIR/.plan-packet-hash" ]] && pass "binding recorded" || fail "binding recorded"
check_eq "binding source is preparation" "$(jq -r '.source' "$FEATURE_DIR/.plan-packet-hash" 2>/dev/null)" "preparation"
[[ -f "$FEATURE_DIR/.plan-reapproval-reason" ]] && pass "reapproval reason set" || fail "reapproval reason set"
check_contains "reapproval reason names the proposed paths" "$(cat "$FEATURE_DIR/.plan-reapproval-reason" 2>/dev/null)" "tools/foo.ts"
check_contains "tool call used the stubbed apply tool" "$(cat "$TOOL_CALLS")" "apply-plan-amendment.ts"

# Test 1 fell through to Step 3, where auto-approval declined: the attention
# state must be needs-user and the log must name the proposed paths and the
# decline reason (REQ-F3).
check_contains "decline escalates to needs-user" "$ATTENTION_CALLS" "needs-user"
check_contains "decline log names the proposed paths" "$LOG_OUT" "tools/foo.ts"
check_contains "decline log names the decline reason" "$LOG_OUT" "risk_high"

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

# Test 4: apply-plan-amendment tool reports applied:false -> needs-user, held
echo "Test 4: apply tool failure escalates to needs-user and holds"
FEATURE_DIR="$TMP/feature4"
mkdir -p "$FEATURE_DIR"
cat > "$FEATURE_DIR/.plan-amendment-proposal.json" <<'PROPOSAL'
{"paths":["tools/baz.ts"],"reason":"needed","proposedAt":"2026-12-30T12:00:00Z"}
PROPOSAL
APPLY_TOOL_REPLY='{"applied":false,"reason":"plan has no Files to Modify section"}'
ATTENTION_CALLS=""
LOG_OUT=""
PLAN_AMENDMENT_LAST_HOLD_REASON=""
plan_amendment_process "test-issue" "$FEATURE_DIR" "test-win" >/dev/null 2>&1
rc=$?
check_eq "apply failure returns 1" "$rc" "1"
check_contains "apply failure escalates to needs-user" "$ATTENTION_CALLS" "needs-user"
check_eq "apply failure hold reason is plan-amendment-pending" "$PLAN_AMENDMENT_LAST_HOLD_REASON" "plan-amendment-pending"

# Test 5: auto-approval accepts -> binding approved, review may proceed
echo "Test 5: auto-approval accepts"
FEATURE_DIR="$TMP/feature5"
mkdir -p "$FEATURE_DIR"
plan_packet_record_binding "$FEATURE_DIR" "preparation"
plan_packet_set_reapproval_reason "$FEATURE_DIR" "Amendment: tools/qux.ts — needed"
APPLY_TOOL_REPLY=""
AUTO_APPROVAL_TOOL_REPLY='{"approve":true,"rule":{"name":"low-risk"}}'
ATTENTION_CALLS=""
plan_amendment_process "test-issue" "$FEATURE_DIR" "test-win" >/dev/null 2>&1
rc=$?
check_eq "auto-approval accept returns 0" "$rc" "0"
check_eq "accepted binding is recorded as approved" "$(jq -r '.approver' "$FEATURE_DIR/.plan-approved" 2>/dev/null)" "automatic"

# Test 6: binding voided outside the amendment path -> needs-user, held
echo "Test 6: voided binding outside the amendment path escalates and holds"
FEATURE_DIR="$TMP/feature6"
mkdir -p "$FEATURE_DIR"
plan_packet_record_binding "$FEATURE_DIR" "approval"
jq '.approver = "human" | .approvedAt = "2026-12-30T00:00:00Z"' "$FEATURE_DIR/.plan-packet-hash" > "$FEATURE_DIR/.plan-packet-hash.tmp" && mv "$FEATURE_DIR/.plan-packet-hash.tmp" "$FEATURE_DIR/.plan-packet-hash"
STUB_BINDING_STATUS="mismatch"
ATTENTION_CALLS=""
LOG_OUT=""
PLAN_AMENDMENT_LAST_HOLD_REASON=""
plan_amendment_process "test-issue" "$FEATURE_DIR" "test-win" >/dev/null 2>&1
rc=$?
STUB_BINDING_STATUS="match"
check_eq "voided binding returns 1" "$rc" "1"
check_contains "voided binding escalates to needs-user" "$ATTENTION_CALLS" "needs-user"
check_eq "voided binding hold reason is plan-approval-voided" "$PLAN_AMENDMENT_LAST_HOLD_REASON" "plan-approval-voided"

# Test 7: plan.md hand-edited outside the seam, packet untouched (the
# HOK-3692 incident's own shape). plan_packet_check_binding only compares
# the packet hash, so it is stubbed to "match"; the real
# plan_packet_recorded_plan_hash / plan_packet_plan_hash (sourced for real
# from plan-packet-binding.sh, unstubbed) must catch the plan hash drift.
echo "Test 7: plan.md-only hand-edit outside the seam escalates and holds"
FEATURE_DIR="$TMP/feature7"
mkdir -p "$FEATURE_DIR"
cat > "$FEATURE_DIR/plan.md" <<'PLAN'
# Task

## Files to Modify
- tools/foo.ts
PLAN
cat > "$FEATURE_DIR/task-packet.md" <<'PACKET'
# Packet
PACKET
recorded_plan_hash="$(plan_packet_plan_hash "$FEATURE_DIR")"
recorded_packet_line="$(plan_packet_current_hash "$FEATURE_DIR")"
recorded_packet_hash="${recorded_packet_line%%$'\t'*}"
jq -n --arg packetHash "$recorded_packet_hash" --arg planHash "$recorded_plan_hash" \
  '{packetHash: $packetHash, planHash: $planHash, source: "approval", approvedAt: "2026-12-30T00:00:00Z", approver: "human"}' \
  > "$FEATURE_DIR/.plan-packet-hash"
# Hand-edit plan.md directly (never through propose/apply-plan-amendment).
printf '\n- tools/bar.ts\n' >> "$FEATURE_DIR/plan.md"
STUB_BINDING_STATUS="match"
ATTENTION_CALLS=""
LOG_OUT=""
PLAN_AMENDMENT_LAST_HOLD_REASON=""
plan_amendment_process "test-issue" "$FEATURE_DIR" "test-win" >/dev/null 2>&1
rc=$?
check_eq "plan.md-only hand-edit returns 1" "$rc" "1"
check_contains "plan.md-only hand-edit escalates to needs-user" "$ATTENTION_CALLS" "needs-user"
check_eq "plan.md-only hand-edit hold reason is plan-approval-voided" "$PLAN_AMENDMENT_LAST_HOLD_REASON" "plan-approval-voided"

echo ""
echo "=== Results: $PASS pass, $FAIL fail ==="
[[ "$FAIL" -eq 0 ]] && exit 0 || exit 1
