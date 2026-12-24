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

# Exercise the real CLI and resolver, including the subsequent policy decision.
eval "$(extract_function write_stage_result)"
eval "$(extract_function stage_failure_decision)"
_write_stage_result_trace_event() { :; }
export HOME="$TMP_ROOT/home" CODEX_HOME="$TMP_ROOT/home/.codex"
mkdir -p "$CODEX_HOME/sessions/2026/12/13"
git -C "$TMP_ROOT" init -q -b task/HOK-3604
git -C "$TMP_ROOT" -c user.email=fake@example.invalid -c user.name=fake commit -qm init --allow-empty

seed_feature() {
  local slug="$1"
  local fd="$TMP_ROOT/features/$slug"
  rm -rf "$fd"
  mkdir -p "$fd"
  cat > "$fd/.coding-result.json" <<'JSON'
{"stage":"coding","status":"running","startedAt":"2026-11-28T15:44:00Z","agent":"codex","model":"openai/gpt-6-luna"}
JSON
  printf '%s\n' "$fd"
}

HEAD_SHA="deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"

# ── Case 1: voluntary stop + executed-model evidence ────────────────────────
fd="$(seed_feature case-voluntary)"
# HOK-3604, Dec 13 17:14. Only the owned Codex turn identifies the stopped model.
ref=bb8835a2-2108-4099-9f83-a4157e006990
(cd "$REPO_DIR" && node --import tsx --input-type=module -e '
  import { appendOwnershipRow } from "./shared/lib/session-ownership.ts";
  appendOwnershipRow(process.argv[1], {sessionRef:process.argv[2], harness:"codex", kind:"coding", model:"gpt-6-luna"});
' "$fd" "$ref")
jq -cn --arg ref "$ref" --arg cwd "$TMP_ROOT"   '{type:"session_meta",timestamp:"2026-12-13T17:13:01Z",payload:{id:$ref,cwd:$cwd}}'   > "$CODEX_HOME/sessions/2026/12/13/rollout-2026-12-13T17-13-01-$ref.jsonl"
cat "$REPO_DIR/tests/fixtures/incident-replay/hok-3604-codex-stop.jsonl" >> "$CODEX_HOME/sessions/2026/12/13/rollout-2026-12-13T17-13-01-$ref.jsonl"
_stage_stamp_settled_without_result "HOK-3531" "$fd" coding "agent-idle-after-launch" "$HEAD_SHA" "" ""
notes="$(jq -r '.notes' "$fd/.coding-result.json")"
status="$(jq -r '.status' "$fd/.coding-result.json")"
exec_model="$(jq -r '.executedModel // empty' "$fd/.coding-result.json")"
evidence_source="$(jq -r '.executionEvidence.source // empty' "$fd/.coding-result.json")"
if [[ "$status" == "failed" \
   && "$notes" == *"agent stopped incomplete (agent-idle-after-launch)"* \
   && "$exec_model" == "gpt-6-luna" \
   && "$evidence_source" == "codex-session" ]] && jq -e '.executionEvidence.status == "direct"' "$fd/.coding-result.json" >/dev/null \
   && stage_failure_decision HOK-3604 "$fd" coding | jq -e '.attribution == "model"' >/dev/null; then
  pass "voluntary stop gets the stopped-incomplete wording and executionEvidence"
else
  fail "voluntary stop evidence wrong (status=$status notes='$notes' model='$exec_model' source='$evidence_source')"
fi

# ── Case 2: voluntary stop but the resolver returned no evidence ────────────
fd="$(seed_feature case-no-evidence)"
_stage_stamp_settled_without_result "HOK-3531" "$fd" coding "agent-idle-after-launch" "$HEAD_SHA" "" ""
notes="$(jq -r '.notes' "$fd/.coding-result.json")"
exec_model="$(jq -r '.executedModel // empty' "$fd/.coding-result.json")"
evidence_source="$(jq -r '.executionEvidence.source // empty' "$fd/.coding-result.json")"
if [[ "$notes" == *"agent stopped incomplete (agent-idle-after-launch)"* \
   && -z "$exec_model" \
   && "$evidence_source" == "unknown" ]]; then
  pass "voluntary stop without resolved model keeps the kind but no evidence"
else
  fail "voluntary stop without evidence wrong (notes='$notes' model='$exec_model' source='$evidence_source')"
fi

# Older, owned sessions cannot supply proof for a launch with no transcript.
(cd "$REPO_DIR" && node --import tsx --input-type=module -e '
  import { appendOwnershipRow } from "./shared/lib/session-ownership.ts";
  for (const sessionRef of [process.argv[2], "missing-session"])
    appendOwnershipRow(process.argv[1], {sessionRef, harness:"codex", kind:"coding", model:"gpt-6-luna"});
' "$fd" "$ref")
_stage_stamp_settled_without_result "HOK-3604" "$fd" coding "agent-idle-after-launch" "$HEAD_SHA"
if jq -e '.executedModel == null and .executionEvidence.status == "missing"' "$fd/.coding-result.json" >/dev/null \
  && stage_failure_decision HOK-3604 "$fd" coding | jq -e '.attribution == "unattributed"' >/dev/null; then
  pass "a prior coder cannot be blamed for a launch with no evidence"
else
  fail "old evidence crossed a launch boundary"
fi

# ── Case 3: harness-hung branch still uses the generic wording ──────────────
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
   && "$evidence_source" == "unknown" ]]; then
  pass "harness-hung keeps the generic wording and never writes executed-model evidence"
else
  fail "harness-hung wording wrong (notes='$notes' hold=$hold_tool model='$exec_model' source='$evidence_source')"
fi

# ── Case 4: .coding-complete present ⇒ generic wording (voluntary branch skipped) ──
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
fd="$(seed_feature case-codex-retirement)"
wavemill_run_tool stage-result-cli.ts update "$fd" coding --executed-model openai/gpt-6.1-terra \
  --execution-evidence-source provider-response --execution-evidence-status direct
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
