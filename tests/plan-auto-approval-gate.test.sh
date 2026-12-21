#!/usr/bin/env bash
# HOK-3471: the mill approves a low-risk plan itself, through the same record
# (plan_packet_record_approval) and accept seam (accept_plan_approval) a
# person's approval uses, and falls through to today's wait on any doubt.
#
# Sources the REAL monitor (WAVEMILL_MONITOR_SOURCE_ONLY=1) and drives
# plan_packet_record_approval / maybe_auto_approve_plan against real
# feature-dir artifacts. Stubbed edges: logging, the stage-result writer (a jq
# stand-in for the node CLI), the planning-boundary check, pane teardown, and
# — where a scenario says so — the decision tool. The end-to-end replay with
# the real tool is tests/journeys/inputs-ready-before-approval.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
TMP="$(mktemp -d -t wavemill-plan-auto-approval-XXXXXX)"
TMP="$(cd "$TMP" && pwd -P)"
SESSION="paa$$"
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

echo "=== automatic plan approval gate (HOK-3471) ==="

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

# ── edge stubs ──────────────────────────────────────────────────────────────
LOG_OUT=""
log() { LOG_OUT+="$*"$'\n'; }
log_warn() { LOG_OUT+="WARN $*"$'\n'; }
write_stage_result() {
  jq -n --arg stage "$2" --arg status "$3" --arg notes "${6:-}" \
    '{stage: $stage, status: $status, notes: $notes}' > "$1/.${2}-result.json"
}
validate_planning_phase_output() { return 0; }
reap_completed_planning_pane() { return 0; }

TOOL_CALLS="$TMP/tool-calls.log"
: > "$TOOL_CALLS"
TOOL_REPLY=""
TOOL_RC=0
REAL_TSX_RUNNER="$(declare -f wavemill_run_tsx_tool)"
stub_tool() {
  wavemill_run_tsx_tool() {
    printf '%s\n' "$*" >> "$TOOL_CALLS"
    [[ "$TOOL_REPLY" == "hang" ]] && { sleep 5; return 0; }
    printf '%s\n' "$TOOL_REPLY"
    return "$TOOL_RC"
  }
}
real_tool() { eval "$REAL_TSX_RUNNER"; }
tool_calls() { grep -c . "$TOOL_CALLS" 2>/dev/null || true; }

AUTO_PACKET=$'# Task\n\n### Key Files\n- `docs/example.md`: write it\n\n## 3. Implementation Approach\nEstimated added lines: 40\n'
RULE='{"id":"oversight-v1","inputs":{"addedLines":40}}'
APPROVE_REPLY="{\"approve\":true,\"rule\":$RULE,\"packetDigest\":\"x\",\"planDigest\":\"y\"}"

new_bound_feature() {
  local name="$1" packet="${2:-$AUTO_PACKET}" fd
  fd="$TMP/worktrees/$name/features/$name"
  mkdir -p "$fd"
  printf '%s' "$packet" > "$fd/task-packet.md"
  printf '# Plan\n\nsteps\n' > "$fd/plan.md"
  plan_packet_record_binding "$fd" "preparation"
  write_stage_result "$fd" planning awaiting_user "" "" "Plan ready for review"
  printf '%s\n' "$fd"
}
field() { jq -r "$2 // \"\"" "$1/.plan-packet-hash" 2>/dev/null; }
planning_status() { jq -r '.status // ""' "$1/.planning-result.json" 2>/dev/null; }

# ── 1. the approval record ───────────────────────────────────────────────────
echo "--- plan_packet_record_approval ---"
fd="$(new_bound_feature record)"
bound="$(field "$fd" .packetHash)"
rc=0; plan_packet_record_approval "$fd" automatic "$RULE" || rc=$?
check_eq "automatic record succeeds on a current preparation binding" "$rc" "0"
check_eq "record says automatic" "$(field "$fd" .approver)" "automatic"
check_eq "record names the rule" "$(field "$fd" .rule.id)" "oversight-v1"
check_eq "record carries the bound packet digest" "$(field "$fd" .packetDigest)" "$bound"
check_eq "binding hashes are untouched" "$(field "$fd" .packetHash)" "$bound"
check_eq "recorded approver reads automatic" "$(plan_packet_recorded_approver "$fd")" "automatic"
plan_packet_record_approval "$fd"
check_eq "a later human annotation never relabels an automatic approval" "$(field "$fd" .approver)" "automatic"

fd="$(new_bound_feature human)"
check_eq "an unapproved binding has no approver" "$(plan_packet_recorded_approver "$fd")" ""
plan_packet_record_approval "$fd"
check_eq "a human approval is recorded as human" "$(field "$fd" .approver)" "human"
jq 'del(.approver)' "$fd/.plan-packet-hash" > "$fd/.tmp" && mv "$fd/.tmp" "$fd/.plan-packet-hash"
check_eq "a legacy approval without approver reads human" "$(plan_packet_recorded_approver "$fd")" "human"

fd="$(new_bound_feature stale-packet)"
before="$(cat "$fd/.plan-packet-hash")"
printf 'changed after the plan\n' >> "$fd/task-packet.md"
rc=0; plan_packet_record_approval "$fd" automatic "$RULE" || rc=$?
check_eq "automatic record refuses a packet changed after binding" "$rc" "1"
check_eq "a refused automatic record writes nothing" "$(cat "$fd/.plan-packet-hash")" "$before"

fd="$(new_bound_feature stale-plan)"
printf 'edited\n' >> "$fd/plan.md"
rc=0; plan_packet_record_approval "$fd" automatic "$RULE" || rc=$?
check_eq "automatic record refuses a plan changed after binding" "$rc" "1"

fd="$(new_bound_feature unbound)"
rm -f "$fd/.plan-packet-hash"
rc=0; plan_packet_record_approval "$fd" automatic "$RULE" || rc=$?
check_eq "automatic record never creates a binding" "$rc:$([[ -f "$fd/.plan-packet-hash" ]] && echo present || echo absent)" "1:absent"

fd="$(new_bound_feature legacy-source)"
plan_packet_record_binding "$fd" "approval"
rc=0; plan_packet_record_approval "$fd" automatic "$RULE" || rc=$?
check_eq "automatic record needs a preparation binding" "$rc" "1"

fd="$(new_bound_feature bad-rule)"
rc=0; plan_packet_record_approval "$fd" automatic "not json" || rc=$?
check_eq "automatic record refuses a malformed rule" "$rc" "1"

# ── 2. the monitor helper ────────────────────────────────────────────────────
echo "--- maybe_auto_approve_plan ---"
stub_tool

PLANNING_MODE=interactive
fd="$(new_bound_feature mode-off)"
: > "$TOOL_CALLS"
rc=0; maybe_auto_approve_plan JRN-1 "$fd" "$TMP/worktrees/mode-off" claude || rc=$?
check_eq "interactive mode never asks the decision tool" "$rc:$(tool_calls)" "1:0"
check_eq "interactive mode leaves the plan awaiting a person" "$(planning_status "$fd")" "awaiting_user"

PLANNING_MODE=auto
fd="$(new_bound_feature approves)"
: > "$TOOL_CALLS"; TOOL_REPLY="$APPROVE_REPLY"; TOOL_RC=0; LOG_OUT=""
rc=0; maybe_auto_approve_plan JRN-1 "$fd" "$TMP/worktrees/approves" claude || rc=$?
check_eq "an approving decision approves" "$rc" "0"
check_eq "planning is completed" "$(planning_status "$fd")" "completed"
check_contains "the stage result names the rule" "$(jq -r .notes "$fd/.planning-result.json")" "oversight-v1"
check_eq "the record says automatic" "$(field "$fd" .approver)" "automatic"
check_contains "the approval is logged at status level" "$LOG_OUT" "Plan approved automatically (rule oversight-v1"
record="$(cat "$fd/.plan-packet-hash")"
rc=0; maybe_auto_approve_plan JRN-1 "$fd" "$TMP/worktrees/approves" claude || rc=$?
check_eq "a restart re-decides nothing and records no second approval" "$rc:$(tool_calls):$(cat "$fd/.plan-packet-hash")" "1:1:$record"

fd="$(new_bound_feature operator-first)"
: > "$TOOL_CALLS"; touch "$fd/.plan-approved"
rc=0; maybe_auto_approve_plan JRN-1 "$fd" "$TMP/worktrees/operator-first" claude || rc=$?
check_eq "an operator approval already given wins; the tool is not asked" "$rc:$(tool_calls)" "1:0"

fd="$(new_bound_feature declines)"
: > "$TOOL_CALLS"; TOOL_REPLY='{"approve":false,"reason":"risk_high"}'; LOG_OUT=""
maybe_auto_approve_plan JRN-1 "$fd" "$TMP/worktrees/declines" claude
maybe_auto_approve_plan JRN-1 "$fd" "$TMP/worktrees/declines" claude
check_eq "a declined plan is decided once per plan/packet identity" "$(tool_calls)" "1"
check_eq "a declined plan keeps waiting" "$(planning_status "$fd"):$(plan_packet_recorded_approver "$fd")" "awaiting_user:"
check_eq "the decline reason is logged once" "$(grep -c 'reason=risk_high' <<<"$LOG_OUT")" "1"
printf 'regenerated\n' >> "$fd/task-packet.md"
plan_packet_record_binding "$fd" "preparation"
maybe_auto_approve_plan JRN-1 "$fd" "$TMP/worktrees/declines" claude
check_eq "a re-bound packet is decided afresh" "$(tool_calls)" "2"

fd="$(new_bound_feature tool-error)"
: > "$TOOL_CALLS"; TOOL_REPLY='garbage'; TOOL_RC=3
rc=0; maybe_auto_approve_plan JRN-1 "$fd" "$TMP/worktrees/tool-error" claude || rc=$?
check_eq "a tool error falls through to the wait" "$rc:$(planning_status "$fd"):$(plan_packet_recorded_approver "$fd")" "1:awaiting_user:"
maybe_auto_approve_plan JRN-1 "$fd" "$TMP/worktrees/tool-error" claude
check_eq "a tool error is not retried on the next pass" "$(tool_calls)" "1"
TOOL_RC=0

fd="$(new_bound_feature tool-hang)"
: > "$TOOL_CALLS"; TOOL_REPLY='hang'
PLAN_AUTO_APPROVAL_TIMEOUT_SECONDS=1
rc=0; maybe_auto_approve_plan JRN-1 "$fd" "$TMP/worktrees/tool-hang" claude || rc=$?
check_eq "a hung tool times out into the wait with no record" "$rc:$(planning_status "$fd"):$(plan_packet_recorded_approver "$fd")" "1:awaiting_user:"
PLAN_AUTO_APPROVAL_TIMEOUT_SECONDS=30

fd="$(new_bound_feature race)"
: > "$TOOL_CALLS"; TOOL_REPLY="$APPROVE_REPLY"
# The packet changes between the decision and acceptance: the record's own
# re-check refuses it and nothing is approved.
wavemill_run_tsx_tool() { printf 'raced\n' >> "$fd/task-packet.md"; printf '%s\n' "$APPROVE_REPLY"; }
rc=0; maybe_auto_approve_plan JRN-1 "$fd" "$TMP/worktrees/race" claude || rc=$?
check_eq "a packet changed at acceptance is not approved" "$rc:$(planning_status "$fd"):$(plan_packet_recorded_approver "$fd")" "1:awaiting_user:"
stub_tool

fd="$(new_bound_feature overreach)"
: > "$TOOL_CALLS"; TOOL_REPLY="$APPROVE_REPLY"; LOG_OUT=""
REJECTIONS=0
validate_planning_phase_output() { return 1; }
handle_planning_overreach_rejection() {
  REJECTIONS=$((REJECTIONS + 1))
  write_stage_result "$2" planning awaiting_user "" "" "Planning edited x. awaiting re-approval"
}
rc=0; maybe_auto_approve_plan JRN-1 "$fd" "$TMP/worktrees/overreach" claude || rc=$?
check_eq "a planning overreach is handled as a rejection, not approved" \
  "$rc:$REJECTIONS:$(planning_status "$fd"):$(plan_packet_recorded_approver "$fd")" "0:1:awaiting_user:"
check_contains "the rejection's re-approval request is kept" "$(jq -r .notes "$fd/.planning-result.json")" "awaiting re-approval"
rc=0; maybe_auto_approve_plan JRN-1 "$fd" "$TMP/worktrees/overreach" claude || rc=$?
check_eq "after an overreach the re-approval belongs to a person" "$rc:$(tool_calls):$REJECTIONS" "1:1:1"
validate_planning_phase_output() { return 0; }

echo "--- real decision tool ---"
real_tool
printf '{"mill":{"planningMode":"auto"}}\n' > "$TMP/repo/.wavemill-config.json"
HIGH_PACKET=$'# Task\n\n### Key Files\n- `docs/example.md`: write it\n\n## 3. Implementation Approach\nEstimated added lines: 40\n\n## 10. Proposed Labels\n\n**Selected**: `Risk: High`\n'
fd="$(new_bound_feature real-unlabelled)"
rc=0; maybe_auto_approve_plan JRN-1 "$fd" "$TMP/worktrees/real-unlabelled" claude || rc=$?
check_eq "the real tool approves an unlabelled packet under oversight-v1" "$rc:$(field "$fd" .approver):$(field "$fd" .rule.id)" "0:automatic:oversight-v1"
fd="$(new_bound_feature real-medium "$AUTO_PACKET")"
LOG_OUT=""
rc=0; maybe_auto_approve_plan JRN-1 "$fd" "$TMP/worktrees/real-medium" claude || rc=$?
check_eq "the real tool approves a medium-risk plan" "$rc:$(planning_status "$fd"):$(field "$fd" .approver)" "0:completed:automatic"
fd="$(new_bound_feature real-high "$HIGH_PACKET")"
LOG_OUT=""
rc=0; maybe_auto_approve_plan JRN-1 "$fd" "$TMP/worktrees/real-high" claude || rc=$?
check_eq "the real tool leaves a high-risk plan waiting" "$rc:$(planning_status "$fd")" "1:awaiting_user"
check_contains "the high-risk reason is logged" "$LOG_OUT" "reason=risk_high"

echo ""
echo "Passed: $PASS  Failed: $FAIL"
(( FAIL == 0 ))
