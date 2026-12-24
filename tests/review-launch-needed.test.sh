#!/usr/bin/env bash
# HOK-3679: one decision for "does this head need a review launch?".
#
# Runs the monitor's own functions against the real review-gate CLI. Only
# liveness is a knob (stage_agent_disposition has its own tests), and only the
# agent launch itself is counted instead of performed.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SOURCE_REPO="$(cd "$SCRIPT_DIR/.." && pwd)"
MONITOR_SCRIPT_FILE="$SOURCE_REPO/shared/lib/wavemill-monitor.sh"
INCIDENT="$SCRIPT_DIR/fixtures/incident-replay/real/hok3679-duplicate-review-launch/incident.json"

PASS=0
FAIL=0
check_eq() {
  if [[ "$2" == "$3" ]]; then echo "  PASS  $1"; PASS=$((PASS + 1)); else
    echo "  FAIL  $1 (expected '$2', got '$3')"; FAIL=$((FAIL + 1)); fi
}

TEST_TMP="$(mktemp -d)"
trap 'rm -rf "$TEST_TMP"' EXIT
export TMPDIR="$TEST_TMP"
unset TOOLS_DIR REVIEW_GATE_BATCH_DECISIONS_JSON

FUNC_FILE="$TEST_TMP/functions.sh"
for fn in review_gate_input_sha review_gate_decision_json monitor_refresh_review_gate_batch review_gate_cache_field review_gate_passes \
  review_gate_deferred review_gate_has_final_evidence review_gate_infra_failure review_gate_decide_disposition \
  review_gate_current_worktree_head review_launch_needed launch_review_at_head review_result_summary \
  record_review_pr_reconciliation handle_review_gate_refusal; do
  # One-line functions end on their own line; longer ones at a bare brace.
  awk -v name="$fn" 'index($0, name "() {") == 1 { capture = 1 }
    capture { print }
    capture && ($0 == "}" || ($0 ~ "^" name && $0 ~ /\}$/)) { exit }' "$MONITOR_SCRIPT_FILE" >> "$FUNC_FILE"
done
# shellcheck source=/dev/null
source "$FUNC_FILE"

ISSUE="HOK-3679"
REPO_DIR="$SOURCE_REPO"
WORKTREE_ROOT="$TEST_TMP/worktrees"
declare -A BRANCH_BY_ISSUE=(["$ISSUE"]="task/slug")

CLI_MODE=real
DISPOSITION='{"kind":"inactive","reason":"not-running"}'
wavemill_run_tool() {
  [[ "$CLI_MODE" == real ]] || return 1
  node --experimental-strip-types --no-warnings "$SOURCE_REPO/tools/${1##*/}" "${@:2}"
}
stage_agent_disposition() { printf '%s\n' "$DISPOSITION"; }
_stage_disposition_act() { HANDOFFS=$((HANDOFFS + 1)); }
monitor_task_registered() { return 0; }
pass_task_field() { [[ "$2" != slug ]] || printf 'slug\n'; }
task_worktree_path_status() { return 0; }
log() { :; }
log_warn() { WARNINGS+="$*"$'\n'; }
log_error() { :; }
review_gate_record_obligations() { printf '[]\n'; }
review_artifacts_with_pr_number() { jq -c '.artifacts' "$1/.review-result.json"; }
strip_ready_label_if_review_not_passed() { :; }
escalate_operator_attention() { ESCALATIONS=$((ESCALATIONS + 1)); }
write_stage_result() { STAGE_WRITES+="$2=$3 "; }
set_task_phase() { :; }
fake_launch() { LAUNCHES=$((LAUNCHES + 1)); }
relaunch_review_after_infra_recovery() { fake_launch; return 6; }

# new_head_fixture — a task worktree with two commits; sets WT, FEATURE, OLD_HEAD, HEAD_SHA.
new_case() {
  rm -rf "$WORKTREE_ROOT"
  WT="$WORKTREE_ROOT/slug"
  FEATURE="$WT/features/slug"
  mkdir -p "$FEATURE"
  git -C "$WT" init -q
  git -C "$WT" -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m one
  OLD_HEAD="$(git -C "$WT" rev-parse HEAD)"
  git -C "$WT" -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m two
  HEAD_SHA="$(git -C "$WT" rev-parse HEAD)"
  CLI_MODE=real
  DISPOSITION='{"kind":"inactive","reason":"not-running"}'
  LAUNCHES=0 HANDOFFS=0 ESCALATIONS=0 STAGE_WRITES="" WARNINGS=""
}

# review_result <status> [head verdict [findings [extra]]] — one tool iteration, or none.
review_result() {
  local status="$1" head="${2:-}" verdict="${3:-}" findings="${4:-[]}" extra="${5:-}"
  [[ -n "$extra" ]] || extra='{}'
  jq -n --arg status "$status" --arg head "$head" --arg verdict "$verdict" --argjson findings "$findings" --argjson extra "$extra" '
    {stage:"review", status:$status, startedAt:"2026-12-14T18:24:06Z", finishedAt:null, agent:"claude", model:"m", notes:null,
     artifacts:({type:"review"} + (if $head == "" then {} else {reviewIterations:[
       {source:"tool", iteration:2, recordedAt:"2026-12-14T18:24:29Z", headSha:$head, verdict:$verdict, findings:$findings} + $extra]} end))}' \
    > "$FEATURE/.review-result.json"
}

decide() {
  local rc=0 reason
  reason="$(review_launch_needed "$ISSUE" "$FEATURE" "$WT" "${1-$HEAD_SHA}")" || rc=$?
  printf '%s %s\n' "$rc" "$reason"
}

BLOCKER='[{"severity":"blocker","disposition":"open","category":"correctness","location":"a.ts:1","description":"broken"}]'
IN_FLIGHT='{"kind":"in-flight","reason":"agent-working"}'
SETTLED='{"kind":"settled","reason":"agent-exited"}'

echo "=== review_launch_needed ==="
new_case
check_eq "no review result at all needs a launch" "0 no-verdict" "$(decide)"
review_result completed
check_eq "a result without a tool verdict needs a launch" "0 no-verdict" "$(decide)"
review_result completed "$OLD_HEAD" ready
check_eq "a verdict at an older head does not cover this one" "0 no-verdict" "$(decide)"
review_result completed "$HEAD_SHA" ready
check_eq "a ready verdict at the head" "1 verdict-at-head" "$(decide)"
review_result running "$HEAD_SHA" ready
check_eq "a verdict counts before the stage is completed" "1 verdict-at-head" "$(decide)"
review_result failed "$HEAD_SHA" not_ready "$BLOCKER"
check_eq "a refused verdict is still a verdict" "1 verdict-at-head" "$(decide)"
review_result failed "$HEAD_SHA" error '[]' '{"reviewToolError":"provider timed out","failureCategory":"native-review-timeout"}'
check_eq "an infrastructure error is not a verdict" "0 no-verdict" "$(decide)"

review_result running
DISPOSITION="$IN_FLIGHT"
check_eq "a live reviewer" "1 reviewer-in-flight" "$(decide)"
DISPOSITION="$SETTLED"
check_eq "a settled reviewer whose result is unconsumed" "1 reviewer-settled" "$(decide)"
review_result running "$HEAD_SHA" ready
check_eq "a settled reviewer that left a verdict" "1 verdict-at-head" "$(decide)"
review_result failed
DISPOSITION='{"kind":"inactive","reason":"not-running"}'
check_eq "once the settled reviewer is consumed, a launch is needed" "0 no-verdict" "$(decide)"

check_eq "an unknown head" "2 undetermined" "$(decide "")"
CLI_MODE=broken
check_eq "a failed verdict read" "2 undetermined" "$(decide)"
CLI_MODE=real
DISPOSITION='{"kind":"in-flight","reason":"progress-unavailable"}'
check_eq "a failed liveness read" "2 undetermined" "$(decide)"
DISPOSITION=''
check_eq "an empty liveness read" "2 undetermined" "$(decide)"

echo "=== launch_review_at_head ==="
gate() { local rc=0; launch_review_at_head "$ISSUE" "$FEATURE" "$WT" "$@" || rc=$?; GATE_RC=$rc; }
new_case
gate fake_launch
check_eq "an admitted launch runs and returns the launcher's status" "0 1" "$GATE_RC $LAUNCHES"
launch_refused() { return 3; }
gate launch_refused
check_eq "a failed launch keeps its own status" "3" "$GATE_RC"
review_result completed "$HEAD_SHA" ready
gate fake_launch
check_eq "a held launch returns 6 and launches nothing" "6 1" "$GATE_RC $LAUNCHES"
review_result running
DISPOSITION="$IN_FLIGHT"
gate fake_launch
check_eq "a live reviewer is left alone" "6 1 0" "$GATE_RC $LAUNCHES $HANDOFFS"
DISPOSITION="$SETTLED"
gate fake_launch
check_eq "a settled reviewer goes to the shared recovery" "6 1 1" "$GATE_RC $LAUNCHES $HANDOFFS"

echo "=== incident replay: verdict recorded after the pass snapshot ==="
new_case
review_result "$(jq -r '.before.stageStatus' "$INCIDENT")"
monitor_refresh_review_gate_batch
review_result "$(jq -r '.after.stageStatus' "$INCIDENT")" "$HEAD_SHA" "$(jq -r '.after.verdict' "$INCIDENT")"
check_eq "the stale snapshot is deferred, not an infrastructure failure" "true false false" \
  "$(review_gate_decision_json "$FEATURE" | jq -r '"\(.deferred) \(.infraFailure) \(.passes)"')"
# The review handler: reconcile the PR, and launch only if that fails.
if ! record_review_pr_reconciliation "$FEATURE" 1 claude m; then gate fake_launch; fi
check_eq "the review handler holds the stale pass" "6" "$GATE_RC"
check_eq "a held pass does not rewrite the finished review" "" "$STAGE_WRITES"
refusal_rc=0
handle_review_gate_refusal "$ISSUE" slug Title "$WT" task/slug main "$FEATURE" 1 || refusal_rc=$?
check_eq "the Ready gate holds the stale pass without failing the review" "6 0 " "$refusal_rc $ESCALATIONS $STAGE_WRITES"
monitor_refresh_review_gate_batch
check_eq "the next pass proceeds to Ready" "yes" "$(review_gate_passes "$FEATURE" && echo yes || echo no)"
record_review_pr_reconciliation "$FEATURE" 1 claude m
check_eq "the next pass completes the review" "review=completed " "$STAGE_WRITES"
check_eq "reviews launched at the reviewed head" "$(jq -r '.expected.duplicateLaunches' "$INCIDENT")" "$LAUNCHES"

echo "=== Ready gate: a real infrastructure failure still recovers ==="
new_case
review_result completed "$OLD_HEAD" ready
monitor_refresh_review_gate_batch
refusal_rc=0
handle_review_gate_refusal "$ISSUE" slug Title "$WT" task/slug main "$FEATURE" 1 || refusal_rc=$?
check_eq "an unreviewed head gets exactly one recovery launch" "6 1" "$refusal_rc $LAUNCHES"

echo "=== Ready gate: a ledger update invalidates both cache paths ==="
new_case
review_result completed "$HEAD_SHA" ready
unset REVIEW_GATE_BATCH_DECISIONS_JSON
check_eq "initial direct verdict is cached as ready" "true" "$(review_gate_decision_json "$FEATURE" | jq -r .passes)"
monitor_refresh_review_gate_batch
check_eq "initial batch verdict is ready" "true" "$(review_gate_decision_json "$FEATURE" | jq -r .passes)"
printf '%s\n' '{"schemaVersion":1,"obligations":[{"id":"rb-1","description":"A blocker arrived after analysis"}]}' \
  > "$FEATURE/.review-blocker-obligations.json"
check_eq "batch refuses to reuse a verdict after a ledger-only write" "true false" \
  "$(review_gate_decision_json "$FEATURE" | jq -r '"\(.deferred) \(.passes)"')"
unset REVIEW_GATE_BATCH_DECISIONS_JSON
check_eq "direct decision refreshes without a stage-result write" "review-obligations-changed" \
  "$(review_gate_decision_json "$FEATURE" | jq -r .failureCategory)"
monitor_refresh_review_gate_batch
check_eq "fresh batch requests verification rather than coding remediation" "false true false" \
  "$(review_gate_decision_json "$FEATURE" | jq -r '"\(.passes) \(.infraFailure) \(.fixableBlockers)"')"
DISPOSITION="$SETTLED"
refusal_rc=0
handle_review_gate_refusal "$ISSUE" slug Title "$WT" task/slug main "$FEATURE" 1 || refusal_rc=$?
check_eq "the settled stale review is relaunched without a coder recovery write" "6 1 " "$refusal_rc $LAUNCHES $STAGE_WRITES"

echo ""
echo "$PASS passed, $FAIL failed"
[[ "$FAIL" -eq 0 ]]
