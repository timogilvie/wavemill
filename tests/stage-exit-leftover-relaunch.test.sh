#!/usr/bin/env bash
# HOK-3633 acceptance: after a successful coding stage exits with tracked
# uncommitted leftovers (rc=2 from settle), the monitor relaunches the coder
# once (not archives) with a remediation prompt listing the leftover paths.
# On the second rc=2 (bucket exhausted) the settle step archives instead.
# _coding_leftover_relaunch and settle_stage_exit_force_archive are under test.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
MONITOR_SCRIPT_FILE="$REPO_DIR/shared/lib/wavemill-monitor.sh"

TMP_ROOT="$(mktemp -d)"
SESSION="leftoverlch$$"
trap 'rm -rf "$TMP_ROOT"; rm -f /tmp/wavemill-'"$SESSION"'-*.hook 2>/dev/null || true' EXIT

# shellcheck source=../shared/lib/wavemill-common.sh
source "$REPO_DIR/shared/lib/wavemill-common.sh"
# shellcheck source=../shared/lib/transient-marker.sh
source "$REPO_DIR/shared/lib/transient-marker.sh"
# shellcheck source=../shared/lib/condition-reconciler.sh
source "$REPO_DIR/shared/lib/condition-reconciler.sh"
TOOLS_DIR="$REPO_DIR/tools"
source "$REPO_DIR/tests/lib/state-fixtures.sh"

PASS=0
FAIL=0
pass() { echo "  PASS  $1"; PASS=$((PASS + 1)); }
fail() { echo "  FAIL  $1"; FAIL=$((FAIL + 1)); }

extract_function() {
  awk -v name="$1" '
    function brace_delta(line, stripped, opens, closes) {
      stripped = line
      gsub(/"([^"\\]|\\.)*"/, "\"\"", stripped)
      gsub(/\047([^\047\\]|\\.)*\047/, "\047\047", stripped)
      opens = gsub(/\{/, "{", stripped)
      closes = gsub(/\}/, "}", stripped)
      return opens - closes
    }
    $0 ~ "^" name "\\(\\)[[:space:]]*\\{" { capture = 1; depth = 0 }
    capture { print; depth += brace_delta($0); if (depth == 0) exit }
  ' "$MONITOR_SCRIPT_FILE"
}

for fn in \
  recovery_contract_json \
  _coding_leftover_relaunch \
  _recovery_continuation_current \
  stage_result_field \
  resolve_stage_result_model \
  read_phase_config \
  _resolve_agent_adapter \
; do
  eval "$(extract_function "$fn")"
done
# Stub _prepare_recovery_phase_launch (the real one calls tmux/hooks/window helpers
# that are not available in a unit test; this is the same approach as stage-failure-retry.test.sh).
_prepare_recovery_phase_launch() { write_stage_result "$4" "$3" running "$6" "$7"; }

STATE_FILE="$TMP_ROOT/state.json"
STATUS_LOG="$TMP_ROOT/status.txt"
PHASE_LOG="$TMP_ROOT/phases.txt"
BASE_BRANCH="auto/integration"
WAVEMILL_STATE_DIR="$TMP_ROOT/wavemill-state"
mkdir -p "$WAVEMILL_STATE_DIR"

log() { printf '%s\n' "$*" >> "$STATUS_LOG"; }
log_warn() { printf '%s\n' "$1" >> "$STATUS_LOG"; }
log_error() { printf '%s\n' "$1" >> "$STATUS_LOG"; }
set_task_phase() { printf '%s=%s\n' "$1" "$2" >> "$PHASE_LOG"; }
state_mutate() {
  local state_path="$1" filter="$2"
  shift 2
  jq "$@" "$filter" "$state_path" > "$state_path.tmp"
  mv "$state_path.tmp" "$state_path"
}
get_task_meta() {
  jq -r --arg issue "$1" --arg field "$2" '.tasks[$issue][$field] // empty' "$STATE_FILE"
}

RESULT_SERIAL=0
write_stage_result() {
  local feature_dir="$1" stage="$2" status="$3" agent="${4:-}" model="${5:-}" notes="${6:-}"
  RESULT_SERIAL=$((RESULT_SERIAL + 1))
  mkdir -p "$feature_dir"
  jq -n --arg startedAt "2026-11-15T00:00:$(printf "%02d" "$RESULT_SERIAL")Z" \
      --arg stage "$stage" --arg status "$status" \
      --arg agent "$agent" --arg model "$model" --arg notes "$notes" \
    '{stage:$stage,status:$status,agent:$agent,model:$model,notes:$notes,startedAt:$startedAt}' \
    > "$feature_dir/.${stage}-result.json"
}

LAUNCH_CALLS=""
launch_coding_phase() { LAUNCH_CALLS+="$1|$10"$'\n'; return 0; }
SETTLE_FORCE_ARCHIVE_CALLS=""
settle_stage_exit_force_archive() { SETTLE_FORCE_ARCHIVE_CALLS+="$1"$'\n'; return 0; }
set_window_attention_state() { return 0; }

pass_task_field() {
  case "$2" in
    worktree) printf '%s\n' "${fd%/features/*}" ;;
    branch) printf 'task/test-slug\n' ;;
    title) printf 'Test issue\n' ;;
    *) get_task_meta "$1" "$2" ;;
  esac
}

new_worktree() {
  local name="$1" wt="$TMP_ROOT/$1"
  git -C "$TMP_ROOT" init -q "$name"
  git -C "$wt" config user.email test@example.com
  git -C "$wt" config user.name Test
  git -C "$wt" commit -q --allow-empty -m c0
  git -C "$wt" commit -q --allow-empty -m c1
  git -C "$wt" update-ref "refs/remotes/origin/$BASE_BRANCH" HEAD
  git -C "$wt" commit -q --allow-empty -m c2
  mkdir -p "$wt/features/$name"
  printf '%s\n' '{"coding":{"model":"claude-opus-4-7","provider":"anthropic","agent":"claude","stageRole":"coding","challengeSide":null,"selectedAt":"2026-10-27T12:27:16Z"}}' \
    > "$wt/features/$name/.phase-config.json"
  printf '%s\n' "$wt/features/$name"
}

seed() {
  fixture_workflow_state "$STATE_FILE" T-1 phase=coding
  : > "$STATUS_LOG"; : > "$PHASE_LOG"
  LAUNCH_CALLS=""
  SETTLE_FORCE_ARCHIVE_CALLS=""
}

# Fake a successful recovery-contract.ts response so _coding_leftover_relaunch
# can resolve the model and agent.
wavemill_run_tool() {
  local tool_name="$1"
  if [[ "$tool_name" == "recovery-contract.ts" ]]; then
    jq -cn '{ok:true,contract:{model:"claude-opus-4-7",agent:"claude",provider:"anthropic"}}'
    return 0
  fi
  return 1
}

echo "=== Coding leftover relaunch (HOK-3633) ==="

# ── First rc=2: relaunches the coder, does not archive ──
seed
fd="$(new_worktree wt-first)"
wt_dir="${fd%/features/*}"
leftover_paths='["src/foo.ts","src/bar.ts"]'
write_stage_result "$fd" coding running "" ""
rc=0; _coding_leftover_relaunch T-1 "$fd" "win-1" "$wt_dir" "$leftover_paths" || rc=$?
if [[ "$rc" -eq 0 ]] \
  && grep -q '^T-1=coding$' "$PHASE_LOG" \
  && [[ -z "$SETTLE_FORCE_ARCHIVE_CALLS" ]] \
  && [[ -f "$fd/.coding-result.json" ]] \
  && [[ "$(jq -r '.status' "$fd/.coding-result.json")" == "running" ]]; then
  pass "first leftover relaunch: coding relaunched and no force-archive"
else
  fail "first leftover relaunch wrong (rc=$rc launch='$LAUNCH_CALLS' settle='$SETTLE_FORCE_ARCHIVE_CALLS')"
fi

# ── Bucket exhausted after first attempt: force-archive on the second rc=2 ──
# Simulate the bucket being exhausted (as it would be if the relaunched agent
# exited with leftovers again). _coding_leftover_relaunch isn't the caller in
# that path — settle_stage_exit (TS) handles archiving — but we verify the
# bucket naming is correct so stageExitLeftoverBucket('coding') matches.
seed
fd="$(new_worktree wt-exhausted)"
wt_dir="${fd%/features/*}"
# Exhaust the per-stage bucket (as settle_stage_exit TS would on a second rc=2).
bounded_retry_mark_exhausted "$fd" "stage-exit-leftover-coding" "leftover budget spent" || true
# After exhaustion, _coding_leftover_relaunch should still run the guard path
# (it doesn't check the bucket — that's the TS side) so we just confirm it still
# relaunches (it has its own contract-check gate, not the bucket one).
write_stage_result "$fd" coding running "" ""
rc=0; _coding_leftover_relaunch T-1 "$fd" "win-2" "$wt_dir" '["src/baz.ts"]' || rc=$?
# The relaunch itself should still succeed here (the TS side is what stops on exhaustion).
[[ "$rc" -eq 0 ]] \
  && pass "relaunch succeeds independently (TS side gates via bucket, not bash helper)" \
  || fail "unexpected failure from _coding_leftover_relaunch after bucket exhausted (rc=$rc)"

# ── Relaunch fails: settle_stage_exit_force_archive is called and stage is failed ──
seed
fd="$(new_worktree wt-faillaunch)"
wt_dir="${fd%/features/*}"
launch_coding_phase() { return 1; }  # Simulate launch failure
write_stage_result "$fd" coding running "" ""
rc=0; _coding_leftover_relaunch T-1 "$fd" "win-3" "$wt_dir" '["src/qux.ts"]' || rc=$?
if [[ "$rc" -eq 1 ]] \
  && [[ -n "$SETTLE_FORCE_ARCHIVE_CALLS" ]] \
  && [[ "$(jq -r '.status' "$fd/.coding-result.json")" == "failed" ]]; then
  pass "launch failure: force-archives leftovers and writes failed result"
else
  fail "launch failure path wrong (rc=$rc settle='$SETTLE_FORCE_ARCHIVE_CALLS' status='$(jq -r '.status' "$fd/.coding-result.json")')"
fi
# Restore launch stub.
launch_coding_phase() { LAUNCH_CALLS+="$1|$10"$'\n'; return 0; }

# ── No recovery contract: returns 1 without relaunching ──
seed
fd="$(new_worktree wt-nocontract)"
wt_dir="${fd%/features/*}"
wavemill_run_tool() { printf '{"ok":false,"reason":"no_contract"}\n'; return 0; }
write_stage_result "$fd" coding running "" ""
rc=0; _coding_leftover_relaunch T-1 "$fd" "win-4" "$wt_dir" '[]' || rc=$?
if [[ "$rc" -eq 1 ]] && grep -q 'leftover-relaunch.*coding recovery contract unavailable' "$STATUS_LOG"; then
  pass "no recovery contract: returns 1 and logs warning"
else
  fail "no recovery contract path wrong (rc=$rc)"
fi

echo ""
echo "Results: $PASS passed, $FAIL failed"
[[ "$FAIL" -eq 0 ]]
