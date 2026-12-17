#!/usr/bin/env bash
# HOK-3531: _stage_stamp_settled_without_result screens the voluntary-stop
# case (coding + agent-idle-after-launch + no .coding-complete + no
# .coding-blocked-completion.json) into the distinct `coding-stopped-incomplete`
# detail wording, so the policy classifies the model as the author of the
# stop. The three parallel cases (harness-hung, blocked-completion present,
# completion marker present) keep the generic "settled without a result"
# wording.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
MONITOR_SCRIPT_FILE="$REPO_DIR/shared/lib/wavemill-monitor.sh"
TOOLS_DIR="$REPO_DIR/tools"

PASS=0
FAIL=0
pass() { PASS=$((PASS + 1)); echo "  PASS  $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL  $1" >&2; }

# Brace-depth-aware extraction (same approach as monitor-late-completion.test.sh).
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
    $0 ~ "^" name "\\(\\)[[:space:]]*\\{" {
      capture = 1
      depth = 0
    }
    capture {
      print
      depth += brace_delta($0)
      if (depth == 0) exit
    }
  ' "$MONITOR_SCRIPT_FILE"
}

# shellcheck source=../shared/lib/wavemill-common.sh
source "$REPO_DIR/shared/lib/wavemill-common.sh"

extracted="$(extract_function _stage_stamp_settled_without_result)"
[[ -n "$extracted" ]] || { echo "Could not extract _stage_stamp_settled_without_result from $MONITOR_SCRIPT_FILE" >&2; exit 1; }
eval "$extracted"

TMP_ROOT="$(mktemp -d)"
trap 'rm -rf "$TMP_ROOT"' EXIT

# ── Stubs ───────────────────────────────────────────────────────────────────
log() { :; }
log_warn() { :; }
log_error() { :; }
stage_result_field() { jq -r --arg f "$3" '.[$f] // empty' "$1/.${2}-result.json" 2>/dev/null || true; }
resolve_stage_result_model() { stage_result_field "$1" "$2" model; }

# A minimal write_stage_result that forwards the new HOK-3531 flags into the
# written result file (mirrors stage-result-cli's --executed-model and
# --execution-evidence-source handling).
write_stage_result() {
  local feature_dir="$1" stage="$2" status="$3" agent="${4:-}" model="${5:-}" notes="${6:-}" artifacts="${7:-}"
  local executed_model_override="${9:-}" evidence_source_override="${10:-}" evidence_status_override="${11:-}"
  local result_file="$feature_dir/.${stage}-result.json" started_at="2026-01-01T00:00:00Z" finished_at="null"
  mkdir -p "$feature_dir"
  [[ -f "$result_file" ]] && started_at="$(jq -r '.startedAt // "2026-01-01T00:00:00Z"' "$result_file" 2>/dev/null)"
  if [[ "$status" == "completed" || "$status" == "aborted" || "$status" == "failed" ]]; then
    finished_at="\"$(date -u +"%Y-%m-%dT%H:%M:%SZ")\""
  fi
  local evidence_block="null"
  if [[ -n "$evidence_source_override" ]]; then
    evidence_block="$(jq -cn --arg source "$evidence_source_override" \
      --arg status "${evidence_status_override:-direct}" \
      '{source:$source,status:$status,recordedAt:"2026-01-01T00:00:00Z"}')"
  fi
  if [[ -n "$artifacts" ]]; then
    jq -n --arg stage "$stage" --arg status "$status" --arg startedAt "$started_at" --argjson finishedAt "$finished_at" \
      --arg agent "$agent" --arg model "$model" --arg notes "$notes" --argjson artifacts "$artifacts" \
      --arg executedModel "$executed_model_override" --argjson evidence "$evidence_block" \
      '{stage:$stage,status:$status,startedAt:$startedAt,finishedAt:$finishedAt,agent:$agent,model:$model,notes:$notes,artifacts:$artifacts}
        + (if $executedModel == "" then {} else {executedModel:$executedModel} end)
        + (if $evidence == null then {} else {executionEvidence:$evidence} end)' \
      > "$result_file"
  else
    jq -n --arg stage "$stage" --arg status "$status" --arg startedAt "$started_at" --argjson finishedAt "$finishedAt" \
      --arg agent "$agent" --arg model "$model" --arg notes "$notes" \
      --arg executedModel "$executed_model_override" --argjson evidence "$evidence_block" \
      '{stage:$stage,status:$status,startedAt:$startedAt,finishedAt:$finishedAt,agent:$agent,model:$model,notes:$notes}
        + (if $executedModel == "" then {} else {executedModel:$executedModel} end)
        + (if $evidence == null then {} else {executionEvidence:$evidence} end)' \
      > "$result_file"
  fi
}

# Stub wavemill_run_tool so stage-executed-model.ts "resolves" the model we
# injected via WAVEMILL_FAKE_EXECUTED_MODEL (direct) or returns non-zero (none).
# allow-executed-model-resolver: test double for the real resolver; the shell
# never writes a direct evidence block itself.
wavemill_run_tool() {
  local tool="$1"; shift
  if [[ "$tool" == "stage-executed-model.ts" ]]; then
    if [[ -n "${WAVEMILL_FAKE_EXECUTED_MODEL:-}" ]]; then
      printf '{"source":"provider-response","model":"%s"}\n' "$WAVEMILL_FAKE_EXECUTED_MODEL"
      return 0
    fi
    return 1
  fi
  return 0
}

seed_feature() {
  local slug="$1"
  local fd="$TMP_ROOT/$slug"
  rm -rf "$fd"
  mkdir -p "$fd"
  cat > "$fd/.coding-result.json" <<'JSON'
{"stage":"coding","status":"running","startedAt":"2026-11-28T15:44:00Z","agent":"codex","model":"openai/gpt-6-luna"}
JSON
  printf '%s\n' "$fd"
}

HEAD_SHA="deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"

# ── Case 1: voluntary stop + executed-model evidence ────────────────────────
WAVEMILL_FAKE_EXECUTED_MODEL="openai/gpt-6-luna"
fd="$(seed_feature case-voluntary)"
_stage_stamp_settled_without_result "HOK-3531" "$fd" coding "agent-idle-after-launch" "$HEAD_SHA" "" ""
notes="$(jq -r '.notes' "$fd/.coding-result.json")"
status="$(jq -r '.status' "$fd/.coding-result.json")"
exec_model="$(jq -r '.executedModel // empty' "$fd/.coding-result.json")"
evidence_source="$(jq -r '.executionEvidence.source // empty' "$fd/.coding-result.json")"
if [[ "$status" == "failed" \
   && "$notes" == *"agent stopped incomplete (agent-idle-after-launch)"* \
   && "$exec_model" == "openai/gpt-6-luna" \
   && "$evidence_source" == "provider-response" ]]; then
  pass "voluntary stop gets the stopped-incomplete wording and executionEvidence"
else
  fail "voluntary stop evidence wrong (status=$status notes='$notes' model='$exec_model' source='$evidence_source')"
fi

# ── Case 2: voluntary stop but the resolver returned no evidence ────────────
unset WAVEMILL_FAKE_EXECUTED_MODEL
fd="$(seed_feature case-no-evidence)"
_stage_stamp_settled_without_result "HOK-3531" "$fd" coding "agent-idle-after-launch" "$HEAD_SHA" "" ""
notes="$(jq -r '.notes' "$fd/.coding-result.json")"
exec_model="$(jq -r '.executedModel // empty' "$fd/.coding-result.json")"
evidence_source="$(jq -r '.executionEvidence.source // empty' "$fd/.coding-result.json")"
if [[ "$notes" == *"agent stopped incomplete (agent-idle-after-launch)"* \
   && -z "$exec_model" \
   && -z "$evidence_source" ]]; then
  pass "voluntary stop without resolved model keeps the kind but no evidence"
else
  fail "voluntary stop without evidence wrong (notes='$notes' model='$exec_model' source='$evidence_source')"
fi

# ── Case 3: harness-hung branch still uses the generic wording ──────────────
WAVEMILL_FAKE_EXECUTED_MODEL="openai/gpt-6-luna"
fd="$(seed_feature case-harness-hung)"
hold_json='{"toolName":"run_tests","toolCallId":"call-1","startedAt":"2026-11-28T15:44:00Z"}'
_stage_stamp_settled_without_result "HOK-3531" "$fd" coding "harness-hung" "$HEAD_SHA" "" "$hold_json"
notes="$(jq -r '.notes' "$fd/.coding-result.json")"
exec_model="$(jq -r '.executedModel // empty' "$fd/.coding-result.json")"
evidence_source="$(jq -r '.executionEvidence.source // empty' "$fd/.coding-result.json")"
hold_tool="$(jq -r '.artifacts.exitEvidence.harnessHold.toolName // empty' "$fd/.coding-result.json")"
if [[ "$notes" == *"agent settled without a result (harness-hung)"* \
   && "$hold_tool" == "run_tests" \
   && -z "$exec_model" \
   && -z "$evidence_source" ]]; then
  pass "harness-hung keeps the generic wording and never writes executed-model evidence"
else
  fail "harness-hung wording wrong (notes='$notes' hold=$hold_tool model='$exec_model' source='$evidence_source')"
fi

# ── Case 4: .coding-complete present ⇒ generic wording (voluntary branch skipped) ──
WAVEMILL_FAKE_EXECUTED_MODEL="openai/gpt-6-luna"
fd="$(seed_feature case-marker-present)"
: > "$fd/.coding-complete"
_stage_stamp_settled_without_result "HOK-3531" "$fd" coding "agent-idle-after-launch" "$HEAD_SHA" "" ""
notes="$(jq -r '.notes' "$fd/.coding-result.json")"
exec_model="$(jq -r '.executedModel // empty' "$fd/.coding-result.json")"
if [[ "$notes" == *"agent settled without a result (agent-idle-after-launch)"* \
   && -z "$exec_model" ]]; then
  pass ".coding-complete present keeps the generic wording and no executed-model"
else
  fail ".coding-complete branch wrong (notes='$notes' model='$exec_model')"
fi

# ── Case 5: .coding-blocked-completion.json present ⇒ generic wording ───────
fd="$(seed_feature case-blocked-completion)"
: > "$fd/.coding-blocked-completion.json"
_stage_stamp_settled_without_result "HOK-3531" "$fd" coding "agent-idle-after-launch" "$HEAD_SHA" "" ""
notes="$(jq -r '.notes' "$fd/.coding-result.json")"
exec_model="$(jq -r '.executedModel // empty' "$fd/.coding-result.json")"
if [[ "$notes" == *"agent settled without a result (agent-idle-after-launch)"* \
   && -z "$exec_model" ]]; then
  pass "blocked-completion present keeps the generic wording"
else
  fail "blocked-completion branch wrong (notes='$notes' model='$exec_model')"
fi

# ── Case 6: non-idle reason (agent-exited) keeps the generic wording ────────
fd="$(seed_feature case-agent-exited)"
_stage_stamp_settled_without_result "HOK-3531" "$fd" coding "agent-exited" "$HEAD_SHA" "" ""
notes="$(jq -r '.notes' "$fd/.coding-result.json")"
if [[ "$notes" == *"agent settled without a result (agent-exited)"* ]]; then
  pass "agent-exited reason keeps the generic wording"
else
  fail "agent-exited wording wrong (notes='$notes')"
fi

# ── Case 7: retirement keeps provider-reported execution identity ───────────
WAVEMILL_FAKE_EXECUTED_MODEL="openai/gpt-6.1-terra"
fd="$(seed_feature case-codex-retirement)"
_stage_stamp_settled_without_result "HOK-3517" "$fd" coding "codex-model-retirement" "$HEAD_SHA" "" ""
notes="$(jq -r '.notes' "$fd/.coding-result.json")"
exec_model="$(jq -r '.executedModel // empty' "$fd/.coding-result.json")"
evidence_source="$(jq -r '.executionEvidence.source // empty' "$fd/.coding-result.json")"
if [[ "$notes" == *"agent settled without a result (codex-model-retirement)"* \
   && "$exec_model" == "openai/gpt-6.1-terra" \
   && "$evidence_source" == "provider-response" ]]; then
  pass "Codex retirement keeps provider-reported execution evidence"
else
  fail "Codex retirement evidence wrong (notes='$notes' model='$exec_model' source='$evidence_source')"
fi

echo
echo "monitor-stopped-incomplete: $PASS passed, $FAIL failed"
(( FAIL == 0 ))
