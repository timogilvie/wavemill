#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
MONITOR_SCRIPT="$REPO_DIR/shared/lib/wavemill-monitor.sh"
COMMON_SCRIPT="$REPO_DIR/shared/lib/wavemill-common.sh"
# Real tools dir for exercising the envelope reader tool before REPO_DIR/TOOLS_DIR
# are reassigned to temp fixtures below.
REAL_TOOLS_DIR="$REPO_DIR/tools"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

extract_function() {
  local function_name="$1"
  awk -v name="$function_name" '
    function brace_delta(line, stripped, opens, closes) {
      stripped = line
      gsub(/"([^"\\]|\\.)*"/, "\"\"", stripped)
      gsub(/\047([^\047\\]|\\.)*\047/, "\047\047", stripped)
      opens = gsub(/\{/, "{", stripped)
      closes = gsub(/\}/, "}", stripped)
      return opens - closes
    }
    $0 ~ "^" name "\\(\\)[[:space:]]*\\{" { capture = 1; depth = 0 }
    capture {
      print
      depth += brace_delta($0)
      if (depth == 0) exit
    }
  ' "$MONITOR_SCRIPT"
}

FUNCS_FILE="$TMP_DIR/review-recovery-functions.sh"
: > "$FUNCS_FILE"
for fn in \
  review_gate_input_sha review_gate_decision_json \
  review_gate_cache_field \
  review_recovery_claim_path \
  review_recovery_write_claim \
  review_recovery_settle_claim \
  review_recovery_pr_json \
  review_recovery_write_audit \
  review_gate_has_final_evidence \
  review_gate_missing_final_evidence \
  review_gate_infra_failure \
  review_result_failure_category \
  review_result_review_head_sha \
  review_infra_recovery_category_label \
  review_infra_recovery_categories_path \
  review_infra_recovery_record_category \
  review_infra_recovery_categories_seen \
  review_infra_recovery_next_action \
  review_result_native_timeout_identity \
  review_recovery_timeout_state_path \
  review_recovery_write_timeout_state \
  review_recovery_native_timeout_repeat \
  review_recovery_clear_ready_handoff_state \
  publish_review_running_bound \
  review_recovery_publish_running \
  native_terminal_failure_kind \
  native_stage_failure_envelope_json \
  review_recovery_coordinator \
  review_recovery_coordinator_locked \
  relaunch_review_after_infra_recovery
do
  extract_function "$fn" >> "$FUNCS_FILE"
  printf '\n' >> "$FUNCS_FILE"
done

source "$COMMON_SCRIPT"
source "$REPO_DIR/shared/lib/bounded-retry.sh"
source "$FUNCS_FILE"

PASS=0
FAIL=0
pass() { echo "  PASS  $1"; PASS=$((PASS + 1)); }
fail() { echo "  FAIL  $1"; FAIL=$((FAIL + 1)); }

assert_eq() {
  local label="$1" expected="$2" actual="$3"
  if [[ "$expected" == "$actual" ]]; then pass "$label"; else fail "$label (expected '$expected', got '$actual')"; fi
}

SESSION="review-recovery-test-$$"
STATE_FILE="$TMP_DIR/state.json"
REPO_DIR="$TMP_DIR/repo"
TOOLS_DIR="$TMP_DIR/tools"
REVIEW_GATE_CLI_PATH="$REAL_TOOLS_DIR/review-gate-remediation-cli.ts"
mkdir -p "$REPO_DIR" "$TOOLS_DIR"

log() { :; }
log_warn() { :; }
log_error() { :; }
wavemill_run_tool() {
  local tool="$1"; shift
  [[ "${tool##*/}" == "review-gate-remediation-cli.ts" || "${tool##*/}" == "read-stage-failure-envelope.ts" ]] || return 127
  local cli="$tool"
  [[ -f "$cli" ]] || cli="$REAL_TOOLS_DIR/$tool"
  (cd "${REAL_TOOLS_DIR%/tools}" && command node --experimental-strip-types --no-warnings "$cli" "$@")
}
marker_clear() { rm -f "$1"; }
monitor_command_timestamp() { printf '2026-09-11T00:00:00Z\n'; }
read_phase_config() { printf 'static\n'; }
agent_validate_phase_launch() { return 0; }
_prepare_recovery_phase_launch() { return 0; }
review_recovery_window_observable() { return 0; }
clear_review_gate_attention() { rm -f "$1/.needs-attention"; }
# HOK-3360: operator attention is raised through the one escalation step; the
# message is the 4th argument (state_dir basis basis_arg message ...).
escalate_operator_attention() { printf '%s\n' "$4" > "$1/.needs-attention"; return 0; }
check_stage_aborted() { return 1; }
_challenge_side_for_issue() {
  if [[ "$1" == *_c ]]; then
    printf 'challenger\n'
  elif [[ -n "${PRIMARY_CHALLENGE_ISSUE:-}" && "$1" == "$PRIMARY_CHALLENGE_ISSUE" ]]; then
    printf 'primary\n'
  else
    printf '\n'
  fi
}
get_task_meta() {
  # $1 issue, $2 key. Only challengePairId is consulted by the code under test.
  if [[ "$2" == "challengePairId" ]]; then
    printf '%s\n' "${TASK_PAIR_ID:-}"
  else
    printf '\n'
  fi
}
challenge_abort_pair() {
  printf '%s|%s|%s|%s|%s\n' "$1" "$4" "$5" "$6" "${9:-pair}" >> "$CHALLENGE_ABORT_LOG"
}
challenge_selection_health_record_review_timeout() {
  printf '%s|%s|%s\n' "$1" "$2" "${3:-}" >> "$RECORD_OUTCOME_LOG"
}
failure_policy_decide() {
  if [[ "${FORCE_TERMINAL_REVIEW_POLICY:-0}" == "1" ]]; then
    printf '{"class":"terminal","nextAction":"manual review"}\n'
  else
    printf '{"class":"retryable","nextAction":"retry"}\n'
  fi
}
review_recovery_native_timeout_repeat() { [[ "${FORCE_TIMEOUT_REPEAT:-0}" == "1" ]]; }
read_stage_status() {
  local feature_dir="$1" stage="$2"
  jq -r '.status // empty' "$feature_dir/.${stage}-result.json" 2>/dev/null || true
}
write_stage_result_with_history() {
  local feature_dir="$1" stage="$2" status="$3" agent="${4:-}" model="${5:-}" notes="${6:-}" artifacts="${7:-}"
  [[ "${WRITE_STAGE_RESULT_FAIL:-0}" != "1" ]] || return 1
  mkdir -p "$feature_dir"
  if [[ -z "$artifacts" ]] || ! jq empty <<<"$artifacts" >/dev/null 2>&1; then
    artifacts='{}'
  fi
  jq -cn --arg stage "$stage" --arg status "$status" --arg agent "$agent" --arg model "$model" --arg notes "$notes" --argjson artifacts "$artifacts" \
    '{stage:$stage,status:$status,agent:$agent,model:$model,notes:$notes,artifacts:$artifacts}' > "$feature_dir/.${stage}-result.json"
}

CONTRACT_AGENT="claude"
CONTRACT_MODEL="claude-sonnet-5"
CONTRACT_PROVIDER="anthropic"
review_recovery_contract_payload() {
  jq -cn --arg agent "$CONTRACT_AGENT" --arg model "$CONTRACT_MODEL" --arg provider "$CONTRACT_PROVIDER" \
    '{stageRole:"review",agent:$agent,model:$model,provider:$provider}'
}

launch_review_phase() {
  printf '%s|%s\n' "${8:-}" "${7:-}" >> "$LAUNCH_LOG"
  return "${LAUNCH_RC:-0}"
}

setup_case() {
  local name="$1"
  CASE_DIR="$TMP_DIR/$name"
  WT_DIR="$CASE_DIR/worktree"
  FEATURE_DIR="$WT_DIR/features/slug"
  LAUNCH_LOG="$CASE_DIR/launch.log"
  CHALLENGE_ABORT_LOG="$CASE_DIR/challenge-abort.log"
  RECORD_OUTCOME_LOG="$CASE_DIR/record-outcome.log"
  mkdir -p "$FEATURE_DIR"
  : > "$LAUNCH_LOG"
  : > "$CHALLENGE_ABORT_LOG"
  : > "$RECORD_OUTCOME_LOG"
  cat > "$STATE_FILE" <<EOF
{"tasks":{"HOK-2999_c":{"phase":"ready","slug":"slug","worktree":"$WT_DIR","branch":"task/slug","provider":"openai","agent":"codex","model":"gpt-5","executionOwner":"queue","paneState":"released","lifecycle":{"resourceDisposition":"released"}}}}
EOF
}

echo "=== Review Recovery Coordinator ==="

assert_eq "PR JSON normalizes leading zeroes" "12" "$(review_recovery_pr_json 0012)"
assert_eq "zero PR JSON remains a valid number" "0" "$(review_recovery_pr_json 000)"

setup_case "stale-prior"
cat > "$FEATURE_DIR/.review-result.json" <<'EOF'
{"stage":"review","status":"failed","agent":"codex","model":"gpt-5","notes":"old infra failure","artifacts":{"type":"review","prNumber":1378,"failureCategory":"review-tool-error","verdict":"error","history":["kept"]}}
EOF
review_recovery_coordinator "HOK-2999_c" "slug" "Task" "$WT_DIR" "task/slug" "auto/integration" "1378" "$FEATURE_DIR" "test recovery" "manual" "manual" "" 0 "false"
assert_eq "stale prior result does not drive launch agent" "claude|claude-sonnet-5" "$(cat "$LAUNCH_LOG")"
assert_eq "successful recovery publishes running" "running" "$(jq -r '.status' "$FEATURE_DIR/.review-result.json")"
assert_eq "task phase moves ready to review" "review" "$(jq -r '.tasks["HOK-2999_c"].phase' "$STATE_FILE")"
assert_eq "state records contract agent" "claude" "$(jq -r '.tasks["HOK-2999_c"].agent' "$STATE_FILE")"
assert_eq "prior verdict preserved in audit" "error" "$(jq -r '.previousReviewResult.artifacts.verdict' "$FEATURE_DIR/.review-rerun-request.json")"

# HOK-2804: the running replay carries the prior attempt's complete verdict.
# Counting it as final evidence let the review-phase handler stamp it
# completed ~20s into the new review, flip the task to ready, and relaunch
# over the live reviewer every backoff interval.
setup_case "running-replay-is-not-final-evidence"
cat > "$FEATURE_DIR/.review-result.json" <<'EOF'
{"stage":"review","status":"completed","agent":"claude","model":"claude-opus-5-5","artifacts":{"type":"review","prNumber":1378,"exitCode":1,"verdict":"error","iterations":1,"blockerCount":0,"reviewToolError":"claude CLI exited with code 1: (empty stderr)"}}
EOF
review_recovery_coordinator "HOK-2999_c" "slug" "Task" "$WT_DIR" "task/slug" "auto/integration" "1378" "$FEATURE_DIR" "test recovery" "manual" "manual" "" 0 "false"
assert_eq "replay publishes running with the prior verdict" "running|error" "$(jq -r '[.status, .artifacts.verdict] | join("|")' "$FEATURE_DIR/.review-result.json")"
if review_gate_has_final_evidence "$FEATURE_DIR"; then
  fail "running replay's prior verdict counted as final evidence"
else
  pass "running replay's prior verdict is not final evidence"
fi

setup_case "launch-failure"
cat > "$FEATURE_DIR/.review-result.json" <<'EOF'
{"stage":"review","status":"failed","agent":"codex","model":"gpt-5","notes":"old infra failure","artifacts":{"type":"review","prNumber":1378,"failureCategory":"review-tool-error","verdict":"error","history":["kept"]}}
EOF
LAUNCH_RC=1 review_recovery_coordinator "HOK-2999_c" "slug" "Task" "$WT_DIR" "task/slug" "auto/integration" "1378" "$FEATURE_DIR" "test recovery" "manual" "manual" "" 0 "false" || true
assert_eq "failed launch restores terminal status" "failed" "$(jq -r '.status' "$FEATURE_DIR/.review-result.json")"
assert_eq "failed launch leaves no running replay" "not-running" "$(jq -r 'if (.artifacts.recoveryReplay.status // "") == "running" then "running" else "not-running" end' "$FEATURE_DIR/.review-result.json")"
assert_eq "failed launch keeps original verdict in audit" "error" "$(jq -r '.previousReviewResult.artifacts.verdict' "$FEATURE_DIR/.review-rerun-request.json")"
assert_eq "failed launch keeps task in ready" "ready" "$(jq -r '.tasks["HOK-2999_c"].phase' "$STATE_FILE")"

setup_case "publication-failure"
touch "$FEATURE_DIR/.needs-attention"
prior_json='{"stage":"review","status":"failed","artifacts":{"type":"review","prNumber":1378}}'
contract_json='{"stageRole":"review","agent":"claude","model":"claude-sonnet-5","provider":"anthropic"}'
if WRITE_STAGE_RESULT_FAIL=1 review_recovery_publish_running \
  "HOK-2999_c" "$FEATURE_DIR" "claude" "claude-sonnet-5" "anthropic" "1378" \
  "manual" "0" "$contract_json" "$prior_json"; then
  fail "failed result publication is reported"
else
  pass "failed result publication is reported"
fi
assert_eq "failed result publication leaves task in ready" "ready" "$(jq -r '.tasks["HOK-2999_c"].phase' "$STATE_FILE")"
assert_eq "failed result publication preserves ready attention" "present" "$([[ -f "$FEATURE_DIR/.needs-attention" ]] && printf present || printf missing)"

setup_case "duplicate"
cat > "$FEATURE_DIR/.review-result.json" <<'EOF'
{"stage":"review","status":"failed","artifacts":{"type":"review","prNumber":1378,"failureCategory":"review-tool-error","verdict":"error"}}
EOF
review_recovery_coordinator "HOK-2999_c" "slug" "Task" "$WT_DIR" "task/slug" "auto/integration" "1378" "$FEATURE_DIR" "test recovery" "manual" "manual" "" 0 "false"
review_recovery_coordinator "HOK-2999_c" "slug" "Task" "$WT_DIR" "task/slug" "auto/integration" "1378" "$FEATURE_DIR" "test recovery" "manual" "manual" "" 0 "false" || true
assert_eq "duplicate recovery launches at most once" "1" "$(wc -l < "$LAUNCH_LOG" | tr -d ' ')"

# HOK-3106: absent-credential / unresolved-provider preflight failures ship as
# `verdict:error + native-runtime-unavailable + empty findings + reviewToolError`.
# The monitor's `review_gate_infra_failure` gate must recognize this shape so
# pending-ready never treats it as a substantive review verdict.
setup_case "runtime-unavailable-shape"
cat > "$FEATURE_DIR/.review-result.json" <<'EOF'
{"stage":"review","status":"failed","agent":"native","artifacts":{"type":"review","failureCategory":"native-runtime-unavailable","verdict":"error","reviewToolError":"OPENROUTER_API_KEY resolved to an empty value for native review.","codeReviewFindings":[]}}
EOF
if review_gate_infra_failure "$FEATURE_DIR"; then
  pass "native-runtime-unavailable no-evidence shape is an infra review failure"
else
  fail "native-runtime-unavailable no-evidence shape is not an infra review failure"
fi

# A substantive `not_ready` verdict with real blockers must NOT match the infra
# gate — otherwise real defects would be laundered into the recovery bucket and
# skip the ready budget.
setup_case "substantive-not-ready-not-infra"
head_sha="$(git rev-parse HEAD)"
jq -n --arg head "$head_sha" '{stage:"review",status:"completed",agent:"native",attemptRef:{task_id:"HOK-2999",run_id:"review-run-test",stage_attempt_id:"review-attempt-test"},artifacts:{type:"review",reviewHeadSha:$head,exitCode:1,verdict:"error",iterations:1,blockerCount:0,reviewIterations:[{source:"tool",iteration:1,headSha:$head,attemptRef:{task_id:"HOK-2999",run_id:"review-run-test",stage_attempt_id:"review-attempt-test"},verdict:"not_ready",findings:[{severity:"blocker",location:"foo.ts:1",category:"correctness",description:"bug"}]}]}}' > "$FEATURE_DIR/.review-result.json"
if review_gate_infra_failure "$FEATURE_DIR"; then
  fail "substantive not_ready leaked into the infra failure gate"
else
  pass "substantive not_ready is not an infra review failure"
fi

setup_case "timeout-classification"
cat > "$FEATURE_DIR/.review-result.json" <<'EOF'
{"stage":"review","status":"failed","agent":"native","model":"kimi-k3","artifacts":{"type":"review","failureCategory":"native-review-timeout","verdict":"error","reviewToolError":"Native review exceeded its wall-clock budget before producing a final JSON result.","effectiveNativeTimeoutMs":300000,"nativeTimeoutMaxMs":1200000,"nativeTimeoutMultiplier":2,"reviewInputDiffBytes":9000,"reviewInputTaskPacketBytes":1000,"reviewInputFileCount":4,"reviewExecutedIdentity":{"substantiveAnalysis":{"resolvedModel":"kimi-k3","agent":"native-openrouter"}}}}
EOF
if review_gate_infra_failure "$FEATURE_DIR"; then
  pass "native-review-timeout is an infra review failure"
else
  fail "native-review-timeout is not an infra review failure"
fi
review_recovery_write_timeout_state "$FEATURE_DIR" "1" "native-review-timeout"
assert_eq "timeout retry writes doubled budget" "600000" "$(jq -r '.effectiveNativeTimeoutMs' "$FEATURE_DIR/.review-infra-recovery.json")"
identity="$(review_result_native_timeout_identity "$FEATURE_DIR")"
if [[ "$identity" == *"9000"* && "$identity" == *"kimi-k3"* ]]; then
  pass "timeout retry identity includes input size and reviewer"
else
  fail "timeout retry identity omits input size or reviewer"
fi

# HOK-3169: a malformed native-review response is also an infra failure that
# must flow through the review-infra-recovery bucket, parallel to
# native-review-timeout above. The artifact is the no-evidence shape that the
# runtime now emits (verdict:error + reviewToolError + failureCategory).
setup_case "malformed-response-classification"
cat > "$FEATURE_DIR/.review-result.json" <<'EOF'
{"stage":"review","status":"failed","agent":"native","model":"gemini-3.1-pro-preview","artifacts":{"type":"review","failureCategory":"native-review-malformed-response","verdict":"error","reviewToolError":"Native review returned malformed response: expected JSON","codeReviewFindings":[]}}
EOF
if review_gate_infra_failure "$FEATURE_DIR"; then
  pass "native-review-malformed-response is an infra review failure (HOK-3169)"
else
  fail "native-review-malformed-response is not an infra review failure"
fi

# HOK-3169: an empty review input diff is a typed infra failure, routed
# through the same bucket as the other review-infra categories so the model
# is never invoked on a zero-byte diff.
setup_case "scope-empty-classification"
cat > "$FEATURE_DIR/.review-result.json" <<'EOF'
{"stage":"review","status":"failed","agent":"native","model":"gemini-3.1-pro-preview","artifacts":{"type":"review","failureCategory":"review-scope-empty","verdict":"error","reviewToolError":"Native review input diff is empty; refusing to invoke the model.","codeReviewFindings":[]}}
EOF
if review_gate_infra_failure "$FEATURE_DIR"; then
  pass "review-scope-empty is an infra review failure (HOK-3169)"
else
  fail "review-scope-empty is not an infra review failure"
fi

setup_case "timeout-exhaustion"
cat > "$FEATURE_DIR/.review-result.json" <<'EOF'
{"stage":"review","status":"failed","agent":"native","model":"kimi-k3","artifacts":{"type":"review","failureCategory":"native-review-timeout","verdict":"error","reviewToolError":"Native review exceeded its wall-clock budget before producing a final JSON result.","effectiveNativeTimeoutMs":1200000,"nativeTimeoutMaxMs":1200000,"nativeTimeoutMultiplier":2}}
EOF
bounded_retry_increment "$FEATURE_DIR" "review-infra-recovery" "same-head:native-review-timeout" >/dev/null
if review_recovery_coordinator "HOK-2999_c" "slug" "Task" "$WT_DIR" "task/slug" "auto/integration" "1378" "$FEATURE_DIR" "test recovery" "infra" "native-review-timeout" "same-head:native-review-timeout" 1 "false"; then
  fail "timeout exhaustion returns failure"
else
  pass "timeout exhaustion returns failure"
fi
assert_eq "timeout exhaustion aborts only challenger with typed reason" "HOK-2999_c|review|claude-sonnet-5|retry_exhausted:native-review-timeout|single" "$(cat "$CHALLENGE_ABORT_LOG")"
assert_eq "challenger exhaustion does not double-record selection outcome" "" "$(cat "$RECORD_OUTCOME_LOG")"

# Exhaustion raises attention without rewriting terminal review evidence.
setup_case "terminal-policy-no-rewrite"
cat > "$FEATURE_DIR/.review-result.json" <<'EOF'
{"stage":"review","status":"failed","agent":"native","artifacts":{"type":"review","failureCategory":"review-scope-empty","verdict":"error","reviewToolError":"empty review input"}}
EOF
cp "$FEATURE_DIR/.review-result.json" "$CASE_DIR/review-result.before"
if FORCE_TERMINAL_REVIEW_POLICY=1 review_recovery_coordinator \
  "HOK-2999" "slug" "Task" "$WT_DIR" "task/slug" "auto/integration" "1378" "$FEATURE_DIR" \
  "test terminal recovery" "infra" "review-scope-empty" "head:terminal" 1 "false"; then
  fail "terminal policy recovery returns failure"
else
  pass "terminal policy recovery returns failure"
fi
assert_eq "terminal policy leaves review evidence unchanged" "yes" "$(cmp -s "$CASE_DIR/review-result.before" "$FEATURE_DIR/.review-result.json" && echo yes || echo no)"
assert_eq "terminal policy still raises attention" "present" \
  "$([[ -f "$FEATURE_DIR/.needs-attention" ]] && printf present || printf missing)"

setup_case "repeat-timeout-no-rewrite"
cat > "$FEATURE_DIR/.review-result.json" <<'EOF'
{"stage":"review","status":"failed","agent":"native","model":"kimi-k3","artifacts":{"type":"review","failureCategory":"native-review-timeout","verdict":"error","reviewToolError":"timeout"}}
EOF
cp "$FEATURE_DIR/.review-result.json" "$CASE_DIR/review-result.before"
if FORCE_TIMEOUT_REPEAT=1 review_recovery_coordinator \
  "HOK-2999" "slug" "Task" "$WT_DIR" "task/slug" "auto/integration" "1378" "$FEATURE_DIR" \
  "test repeated timeout" "infra" "native-review-timeout" "head:timeout" 1 "false"; then
  fail "repeated timeout recovery returns failure"
else
  pass "repeated timeout recovery returns failure"
fi
assert_eq "repeated timeout leaves review evidence unchanged" "yes" "$(cmp -s "$CASE_DIR/review-result.before" "$FEATURE_DIR/.review-result.json" && echo yes || echo no)"
assert_eq "repeated timeout still raises attention" "present" \
  "$([[ -f "$FEATURE_DIR/.needs-attention" ]] && printf present || printf missing)"

# Primary-side review-timeout exhaustion never aborts the pair, so it must feed
# the terminal outcome to selection health directly (HOK-3064).
setup_case "timeout-exhaustion-primary"
PRIMARY_CHALLENGE_ISSUE="HOK-2999"
TASK_PAIR_ID="HOK-2999"
cat > "$STATE_FILE" <<EOF
{"tasks":{"HOK-2999":{"phase":"ready","slug":"slug","worktree":"$WT_DIR","branch":"task/slug","provider":"openrouter","agent":"native-openrouter","model":"kimi-k2"}}}
EOF
cat > "$FEATURE_DIR/.review-result.json" <<'EOF'
{"stage":"review","status":"failed","agent":"native","model":"kimi-k2","artifacts":{"type":"review","failureCategory":"native-review-timeout","verdict":"error","reviewToolError":"Native review exceeded its wall-clock budget before producing a final JSON result.","effectiveNativeTimeoutMs":1200000,"nativeTimeoutMaxMs":1200000,"nativeTimeoutMultiplier":2}}
EOF
cat > "$FEATURE_DIR/.review-failure-envelope.json" <<'EOF'
{"schemaVersion":"1.0","stage":"review","cause":"stage-timeout","stopReason":"wall_clock_limit","budgetExhausted":{"kind":"wall_clock","stopReason":"wall_clock_limit","limit":300000,"used":300000,"progress":{"turnsCompleted":8,"toolCallsExecuted":12,"wallClockMs":300000,"mutationFailures":0,"providerWaitMs":0,"providerErrorRetries":0,"interruptedRequest":true}}}
EOF
CONTRACT_AGENT="native-openrouter"
CONTRACT_MODEL="kimi-k2"
CONTRACT_PROVIDER="openrouter"
bounded_retry_increment "$FEATURE_DIR" "review-infra-recovery" "same-head:native-review-timeout" >/dev/null
if review_recovery_coordinator "HOK-2999" "slug" "Task" "$WT_DIR" "task/slug" "auto/integration" "1378" "$FEATURE_DIR" "test recovery" "infra" "native-review-timeout" "same-head:native-review-timeout" 1 "false"; then
  fail "primary timeout exhaustion returns failure"
else
  pass "primary timeout exhaustion returns failure"
fi
assert_eq "primary exhaustion records selection outcome with pair/reviewer and budget evidence directory" "HOK-2999|kimi-k2|$FEATURE_DIR" "$(cat "$RECORD_OUTCOME_LOG")"
assert_eq "primary exhaustion does not abort the pair" "" "$(cat "$CHALLENGE_ABORT_LOG")"
unset PRIMARY_CHALLENGE_ISSUE TASK_PAIR_ID
CONTRACT_AGENT="claude"
CONTRACT_MODEL="claude-sonnet-5"
CONTRACT_PROVIDER="anthropic"

echo ""
echo "=== Native stage-failure envelope precedence (HOK-3064) ==="
ENV_CASE_DIR="$TMP_DIR/envelope-precedence"
mkdir -p "$ENV_CASE_DIR"
KIMI_DETAIL="Native review exceeded its wall-clock budget before producing a final JSON result."
# Without typed evidence, the Kimi wall-clock message matches no substring — the
# exact shape that previously degraded to native-unclassified (HOK-3052).
assert_eq "kimi timeout detail is unclassified without typed evidence" "native-unclassified" "$(native_terminal_failure_kind "$KIMI_DETAIL" "")"
cat > "$ENV_CASE_DIR/.review-failure-envelope.json" <<'EOF'
{"schemaVersion":"1.0","stage":"review","cause":"stage-timeout","stopReason":"wall_clock_limit","provider":"openrouter","model":"kimi-k2","agent":"native-openrouter","evidence":{"source":"native-runtime","detail":"Native review exceeded its wall-clock budget before producing a final JSON result."},"createdAt":"2026-09-22T00:00:00Z"}
EOF
ENVELOPE_JSON="$(TOOLS_DIR="$REAL_TOOLS_DIR" native_stage_failure_envelope_json "$ENV_CASE_DIR" "review")"
assert_eq "review envelope yields typed native-stage-timeout kind" "native-stage-timeout" "$(printf '%s' "$ENVELOPE_JSON" | jq -r '.failureKind')"
assert_eq "review envelope carries canonical provider identity" "openrouter" "$(printf '%s' "$ENVELOPE_JSON" | jq -r '.provider')"
assert_eq "review envelope carries canonical model identity" "kimi-k2" "$(printf '%s' "$ENVELOPE_JSON" | jq -r '.model')"

echo "=== Cross-category review recovery budget (HOK-3631) ==="
setup_case "cross-category-recovery"
git -C "$WT_DIR" init -q
git -C "$WT_DIR" config user.email test@example.com
git -C "$WT_DIR" config user.name Test
echo baseline > "$WT_DIR/file.txt"
git -C "$WT_DIR" add file.txt
git -C "$WT_DIR" commit -qm baseline
RECOVERY_HEAD="$(git -C "$WT_DIR" rev-parse HEAD)"
TICK_FILE="$CASE_DIR/tick-clock"
export WAVEMILL_TICK_CLOCK_FILE="$TICK_FILE"
export WAVEMILL_TICK_CLOCK_EPOCH=1000000000
for tick in 0 100 200; do
  printf '%s 1000000000\n' "$tick" > "$TICK_FILE"
  category=""
  case "$tick" in
    0) category=review-tool-timeout ;;
    100) category=review-tool-error ;;
    200) category=review-infrastructure-timeout ;;
  esac
  jq -n --arg category "$category" --arg head "$RECOVERY_HEAD" '{
    stage:"review",status:"failed",startedAt:"2026-12-19T00:00:00Z",finishedAt:"2026-12-19T00:01:00Z",
    agent:"claude",model:"fixture-reviewer",notes:null,
    artifacts:{type:"review",reviewHeadSha:$head,reviewIterations:[{
      iteration:1,source:"tool",headSha:$head,recordedAt:"2026-12-19T00:01:00Z",
      verdict:"error",failureCategory:$category,reviewToolError:"transient",findings:[]
    }]}
  }' > "$FEATURE_DIR/.review-result.json"
  relaunch_review_after_infra_recovery "HOK-2999" "slug" "Task" "$WT_DIR" "task/slug" "auto/integration" "1378" "$FEATURE_DIR" || true
done
assert_eq "mixed categories launch twice before limit" "2" "$(wc -l < "$LAUNCH_LOG" | tr -d ' ')"
if bounded_retry_is_exhausted "$FEATURE_DIR" "review-infra-recovery"; then pass "mixed categories exhaust one head-keyed budget"; else fail "mixed categories did not exhaust shared budget"; fi
ATTENTION="$(cat "$FEATURE_DIR/.needs-attention")"
for expected in "${RECOVERY_HEAD:0:7}" review-tool-timeout review-tool-error review-infrastructure-timeout; do
  if [[ "$ATTENTION" == *"$expected"* ]]; then pass "attention names $expected"; else fail "attention omits $expected"; fi
done
unset WAVEMILL_TICK_CLOCK_FILE WAVEMILL_TICK_CLOCK_EPOCH

echo ""
echo "Passed: $PASS"
echo "Failed: $FAIL"
[[ "$FAIL" -eq 0 ]]
