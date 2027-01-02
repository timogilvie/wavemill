#!/usr/bin/env bash
# HOK-3309: gate held selections behind a confirmation prompt (interactive)
# or a --force token (command-file). Held data is read from the picker's hold
# map; this test exercises the gate through the shared helper defined in
# shared/lib/wavemill-common.sh, driving it with synthetic hold maps and
# stdin answers.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
COMMON_SCRIPT="$REPO_DIR/shared/lib/wavemill-common.sh"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

extract_function() {
  local source_file="$1"
  local function_name="$2"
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
  ' "$source_file"
}

FUNCS_FILE="$TMP_DIR/funcs.sh"
: > "$FUNCS_FILE"
for fn in \
    wavemill_hold_share_line \
    wavemill_gate_held_selection \
    wavemill_record_launch_override \
    wavemill_stage_launch_override \
    wavemill_flush_pending_launch_override; do
  extract_function "$COMMON_SCRIPT" "$fn" >> "$FUNCS_FILE"
  printf '\n' >> "$FUNCS_FILE"
done

# Extract operator_event_record for the gate's event recording.
extract_function "$REPO_DIR/shared/lib/transient-marker.sh" "operator_event_record" >> "$FUNCS_FILE"
printf '\n' >> "$FUNCS_FILE"

# Minimal log / log_warn stubs so the gate's refusal / decline lines are
# captured into a file we can inspect in the assertions.
cat <<'STUBS' >> "$FUNCS_FILE"
LOG_SINK="${LOG_SINK:-/dev/null}"
log() {
  local level="${1:-info}"; shift || true
  printf '[%s] %s\n' "$level" "$*" >>"$LOG_SINK"
}
log_warn() {
  printf '[warn] %s\n' "$*" >>"$LOG_SINK"
}
task_dir_ensure() { mkdir -p "$1"; }
STUBS

# shellcheck disable=SC1090
source "$FUNCS_FILE"

PASS=0
FAIL=0
pass() { printf '  PASS  %s\n' "$1"; PASS=$((PASS + 1)); }
fail() { printf '  FAIL  %s\n' "$1"; FAIL=$((FAIL + 1)); }

# Shared fixture: HOK-9003 is held on failure-policy.random.test.ts vs
# HOK-9000 (PR #1703); 9001 and 9002 are free.
HELD_FIXTURE=$(cat <<'JSON'
{
  "HOK-9003": {
    "reason": "conflicts_with_in_flight",
    "detail": {
      "kind": "conflicts_with_in_flight",
      "taskId": "HOK-9000",
      "prNumber": 1703,
      "files": ["failure-policy.random.test.ts"]
    }
  }
}
JSON
)

echo "=== REQ-F1: single held prompt text ==="
OUT=$(WAVEMILL_HELD_DETAILS_JSON="$HELD_FIXTURE" \
  wavemill_gate_held_selection interactive 0 HOK-9001 HOK-9003 < <(printf 'N\n') 2>"$TMP_DIR/stderr1")
EXPECTED='HOK-9003 is held: shares failure-policy.random.test.ts with HOK-9000 (PR #1703). Launch anyway? [y/N]'
if grep -qF "$EXPECTED" "$TMP_DIR/stderr1"; then
  pass "single held: exact prompt text"
else
  fail "single held: exact prompt text"
  echo "stderr was:" && cat "$TMP_DIR/stderr1"
fi

# Declining launches only HOK-9001
APPROVED=$(printf '%s' "$OUT" | tr '\n' ',' | sed 's/,$//')
if [[ "$APPROVED" == "HOK-9001" ]]; then
  pass "decline: only HOK-9001 approved"
else
  fail "decline: only HOK-9001 approved (got '$APPROVED')"
fi

echo ""
echo "=== REQ-F2: decline variants ==="
for answer in '' 'maybe'; do
  OUT=$(WAVEMILL_HELD_DETAILS_JSON="$HELD_FIXTURE" \
    wavemill_gate_held_selection interactive 0 HOK-9001 HOK-9003 < <(printf '%s\n' "$answer") 2>/dev/null)
  APPROVED=$(printf '%s' "$OUT" | tr '\n' ',' | sed 's/,$//')
  if [[ "$APPROVED" == "HOK-9001" ]]; then
    pass "decline with '${answer}': only free IDs approved"
  else
    fail "decline with '${answer}': only free IDs approved (got '$APPROVED')"
  fi
done

# EOF decline
OUT=$(WAVEMILL_HELD_DETAILS_JSON="$HELD_FIXTURE" \
  wavemill_gate_held_selection interactive 0 HOK-9001 HOK-9003 </dev/null 2>/dev/null)
APPROVED=$(printf '%s' "$OUT" | tr '\n' ',' | sed 's/,$//')
if [[ "$APPROVED" == "HOK-9001" ]]; then
  pass "EOF: only free IDs approved"
else
  fail "EOF: only free IDs approved (got '$APPROVED')"
fi

echo ""
echo "=== REQ-F3: accept with y records override ==="
OVERRIDES="$TMP_DIR/overrides.jsonl"
OUT=$(WAVEMILL_HELD_DETAILS_JSON="$HELD_FIXTURE" \
  WAVEMILL_GATE_OVERRIDES_FILE="$OVERRIDES" \
  wavemill_gate_held_selection interactive 0 HOK-9001 HOK-9003 < <(printf 'y\n') 2>/dev/null)
APPROVED=$(printf '%s' "$OUT" | tr '\n' ',' | sed 's/,$//')
if [[ "$APPROVED" == "HOK-9001,HOK-9003" ]]; then
  pass "accept y: both approved, order preserved"
else
  fail "accept y: both approved (got '$APPROVED')"
fi

# Exactly one override with the expected payload
OVERRIDE_COUNT=$(grep -c . "$OVERRIDES" 2>/dev/null || echo 0)
if [[ "$OVERRIDE_COUNT" == "1" ]]; then
  pass "accept y: exactly one launch-override recorded"
else
  fail "accept y: exactly one override (got $OVERRIDE_COUNT)"
fi

OVERRIDE_JSON=$(head -1 "$OVERRIDES")
for field_check in \
  '.issue|HOK-9003' \
  '.source|interactive' \
  '.answer|y' \
  '.holdReason|conflicts_with_in_flight' \
  '.conflictIssue|HOK-9000' \
  '.conflictPr|1703'; do
  field="${field_check%%|*}"
  expected="${field_check#*|}"
  actual=$(jq -r "$field // empty" <<<"$OVERRIDE_JSON")
  if [[ "$actual" == "$expected" ]]; then
    pass "override $field=$expected"
  else
    fail "override $field=$expected (got '$actual')"
  fi
done

FILES_JSON=$(jq -c '.files' <<<"$OVERRIDE_JSON")
if [[ "$FILES_JSON" == '["failure-policy.random.test.ts"]' ]]; then
  pass "override files carries the shared file"
else
  fail "override files carries the shared file (got '$FILES_JSON')"
fi

# Case-insensitive accept
OUT=$(WAVEMILL_HELD_DETAILS_JSON="$HELD_FIXTURE" \
  wavemill_gate_held_selection interactive 0 HOK-9003 < <(printf 'Y\n') 2>/dev/null)
if [[ "$OUT" == "HOK-9003" ]]; then
  pass "accept Y: case-insensitive"
else
  fail "accept Y: case-insensitive (got '$OUT')"
fi
OUT=$(WAVEMILL_HELD_DETAILS_JSON="$HELD_FIXTURE" \
  wavemill_gate_held_selection interactive 0 HOK-9003 < <(printf 'yes\n') 2>/dev/null)
if [[ "$OUT" == "HOK-9003" ]]; then
  pass "accept yes: full word"
else
  fail "accept yes: full word (got '$OUT')"
fi

echo ""
echo "=== REQ-F4: launch-next-only never prompts ==="
OVERRIDES="$TMP_DIR/overrides_free.jsonl"
OUT=$(WAVEMILL_HELD_DETAILS_JSON="$HELD_FIXTURE" \
  WAVEMILL_GATE_OVERRIDES_FILE="$OVERRIDES" \
  wavemill_gate_held_selection interactive 0 HOK-9001 HOK-9002 </dev/null 2>"$TMP_DIR/stderr_free")
APPROVED=$(printf '%s' "$OUT" | tr '\n' ',' | sed 's/,$//')
if [[ "$APPROVED" == "HOK-9001,HOK-9002" ]]; then
  pass "free-only: both launch"
else
  fail "free-only: both launch (got '$APPROVED')"
fi
if ! grep -qF "Launch anyway" "$TMP_DIR/stderr_free"; then
  pass "free-only: no prompt text"
else
  fail "free-only: no prompt text"
fi
if [[ ! -s "$OVERRIDES" ]]; then
  pass "free-only: no overrides recorded"
else
  fail "free-only: no overrides recorded"
fi

echo ""
echo "=== REQ-F5: y! accepts every hold in the batch ==="
HELD_FIXTURE_TWO=$(cat <<'JSON'
{
  "HOK-9002": {
    "reason": "conflicts_with_in_flight",
    "detail": {"kind": "conflicts_with_in_flight", "taskId": "HOK-8999", "files": ["other.test.ts"]}
  },
  "HOK-9003": {
    "reason": "conflicts_with_in_flight",
    "detail": {"kind": "conflicts_with_in_flight", "taskId": "HOK-9000", "prNumber": 1703, "files": ["failure-policy.random.test.ts"]}
  }
}
JSON
)
OVERRIDES="$TMP_DIR/overrides_bang.jsonl"
OUT=$(WAVEMILL_HELD_DETAILS_JSON="$HELD_FIXTURE_TWO" \
  WAVEMILL_GATE_OVERRIDES_FILE="$OVERRIDES" \
  wavemill_gate_held_selection interactive 0 HOK-9001 HOK-9002 HOK-9003 < <(printf 'y!\n') 2>"$TMP_DIR/stderr_bang")
APPROVED=$(printf '%s' "$OUT" | tr '\n' ',' | sed 's/,$//')
if [[ "$APPROVED" == "HOK-9001,HOK-9002,HOK-9003" ]]; then
  pass "y!: all three approved in order"
else
  fail "y!: all three approved in order (got '$APPROVED')"
fi
PROMPT_COUNT=$(grep -c 'Launch anyway' "$TMP_DIR/stderr_bang" 2>/dev/null || echo 0)
if [[ "$PROMPT_COUNT" == "1" ]]; then
  pass "y!: exactly one prompt question"
else
  fail "y!: exactly one prompt (got $PROMPT_COUNT)"
fi
OVERRIDE_COUNT=$(grep -c . "$OVERRIDES" 2>/dev/null || echo 0)
if [[ "$OVERRIDE_COUNT" == "2" ]]; then
  pass "y!: exactly two override records"
else
  fail "y!: exactly two override records (got $OVERRIDE_COUNT)"
fi
ALL_BANG=$(grep -c '"answer":"y!"' "$OVERRIDES" 2>/dev/null || echo 0)
if [[ "$ALL_BANG" == "2" ]]; then
  pass "y!: both overrides carry answer=y!"
else
  fail "y!: both overrides carry answer=y! (got $ALL_BANG)"
fi

echo ""
echo "=== REQ-F6: command-file refuses without --force ==="
LOG_SINK="$TMP_DIR/mill.log"
: > "$LOG_SINK"
OVERRIDES="$TMP_DIR/overrides_cmd_noforce.jsonl"
OUT=$(WAVEMILL_HELD_DETAILS_JSON="$HELD_FIXTURE" \
  WAVEMILL_GATE_OVERRIDES_FILE="$OVERRIDES" \
  LOG_SINK="$LOG_SINK" \
  wavemill_gate_held_selection command-file 0 HOK-9003 </dev/null 2>/dev/null)
if [[ -z "$OUT" ]]; then
  pass "command-file no force: nothing approved"
else
  fail "command-file no force: nothing approved (got '$OUT')"
fi
if grep -qF '[launch-refusal] HOK-9003 is held: shares failure-policy.random.test.ts with HOK-9000 (PR #1703) — re-issue with --force to override' "$LOG_SINK"; then
  pass "command-file no force: exact refusal line"
else
  fail "command-file no force: exact refusal line"
  cat "$LOG_SINK"
fi
if [[ ! -s "$OVERRIDES" ]]; then
  pass "command-file no force: no override recorded"
else
  fail "command-file no force: no override recorded"
fi

# 1 3 with no force launches only HOK-9001 (the free one)
OVERRIDES_MIXED="$TMP_DIR/overrides_cmd_mixed.jsonl"
OUT=$(WAVEMILL_HELD_DETAILS_JSON="$HELD_FIXTURE" \
  WAVEMILL_GATE_OVERRIDES_FILE="$OVERRIDES_MIXED" \
  LOG_SINK="$LOG_SINK" \
  wavemill_gate_held_selection command-file 0 HOK-9001 HOK-9003 </dev/null 2>/dev/null)
APPROVED=$(printf '%s' "$OUT" | tr '\n' ',' | sed 's/,$//')
if [[ "$APPROVED" == "HOK-9001" ]]; then
  pass "command-file mixed: free IDs still launch"
else
  fail "command-file mixed: free IDs still launch (got '$APPROVED')"
fi

echo ""
echo "=== REQ-F7: command-file with --force launches and records ==="
OVERRIDES_FORCE="$TMP_DIR/overrides_cmd_force.jsonl"
OUT=$(WAVEMILL_HELD_DETAILS_JSON="$HELD_FIXTURE" \
  WAVEMILL_GATE_OVERRIDES_FILE="$OVERRIDES_FORCE" \
  wavemill_gate_held_selection command-file 1 HOK-9003 </dev/null 2>/dev/null)
if [[ "$OUT" == "HOK-9003" ]]; then
  pass "command-file --force: held approved"
else
  fail "command-file --force: held approved (got '$OUT')"
fi
OVERRIDE_JSON=$(head -1 "$OVERRIDES_FORCE")
SOURCE=$(jq -r '.source // empty' <<<"$OVERRIDE_JSON")
ANSWER=$(jq -r '.answer // empty' <<<"$OVERRIDE_JSON")
if [[ "$SOURCE" == "command-file" && "$ANSWER" == "--force" ]]; then
  pass "command-file --force: override has source=command-file, answer=--force"
else
  fail "command-file --force: source=$SOURCE answer=$ANSWER"
fi

# --force 1 3 — the free ID gets no override recorded
OVERRIDES_FORCE_MIX="$TMP_DIR/overrides_cmd_force_mix.jsonl"
OUT=$(WAVEMILL_HELD_DETAILS_JSON="$HELD_FIXTURE" \
  WAVEMILL_GATE_OVERRIDES_FILE="$OVERRIDES_FORCE_MIX" \
  wavemill_gate_held_selection command-file 1 HOK-9001 HOK-9003 </dev/null 2>/dev/null)
APPROVED=$(printf '%s' "$OUT" | tr '\n' ',' | sed 's/,$//')
if [[ "$APPROVED" == "HOK-9001,HOK-9003" ]]; then
  pass "command-file --force mixed: both launch in order"
else
  fail "command-file --force mixed: both launch in order (got '$APPROVED')"
fi
OVERRIDE_COUNT=$(grep -c . "$OVERRIDES_FORCE_MIX" 2>/dev/null || echo 0)
if [[ "$OVERRIDE_COUNT" == "1" ]]; then
  pass "command-file --force mixed: one override (for held only)"
else
  fail "command-file --force mixed: one override (got $OVERRIDE_COUNT)"
fi

echo ""
echo "=== REQ-F8: startup + monitor payloads match on every field except at ==="
OVERRIDES_I="$TMP_DIR/overrides_parity_i.jsonl"
(WAVEMILL_HELD_DETAILS_JSON="$HELD_FIXTURE" \
  WAVEMILL_GATE_OVERRIDES_FILE="$OVERRIDES_I" \
  wavemill_gate_held_selection interactive 0 HOK-9001 HOK-9003 < <(printf 'y\n') 2>/dev/null) >/dev/null
INTERACTIVE_OVERRIDE=$(head -1 "$OVERRIDES_I")

OVERRIDES_C="$TMP_DIR/overrides_parity_c.jsonl"
(WAVEMILL_HELD_DETAILS_JSON="$HELD_FIXTURE" \
  WAVEMILL_GATE_OVERRIDES_FILE="$OVERRIDES_C" \
  wavemill_gate_held_selection command-file 1 HOK-9003 </dev/null 2>/dev/null) >/dev/null
CMD_OVERRIDE=$(head -1 "$OVERRIDES_C")

I_WITHOUT_AT=$(jq -c 'del(.at, .source, .answer)' <<<"$INTERACTIVE_OVERRIDE")
C_WITHOUT_AT=$(jq -c 'del(.at, .source, .answer)' <<<"$CMD_OVERRIDE")
if [[ "$I_WITHOUT_AT" == "$C_WITHOUT_AT" ]]; then
  pass "both paths agree on issue/holdReason/files/conflictIssue/conflictPr"
else
  fail "both paths agree on payload"
  echo "  interactive: $I_WITHOUT_AT"
  echo "  command-file: $C_WITHOUT_AT"
fi

echo ""
echo "=== edge: missing files field ==="
HELD_NO_FILES=$(cat <<'JSON'
{"HOK-9003": {"reason": "touch_set_unknown", "detail": {"kind": "touch_set_unknown"}}}
JSON
)
OUT=$(WAVEMILL_HELD_DETAILS_JSON="$HELD_NO_FILES" \
  wavemill_gate_held_selection interactive 0 HOK-9003 < <(printf 'y\n') 2>"$TMP_DIR/stderr_nofiles")
if grep -qF "HOK-9003 is held: touch_set_unknown" "$TMP_DIR/stderr_nofiles"; then
  pass "missing files: prompt falls back to reason"
else
  fail "missing files: prompt falls back"
  cat "$TMP_DIR/stderr_nofiles"
fi

echo ""
echo "=== wavemill_record_launch_override writes contract and emits event ==="
FEATURE_DIR="$TMP_DIR/feature"
mkdir -p "$FEATURE_DIR"
OVERRIDE_JSON='{"issue":"HOK-9003","source":"interactive","answer":"y","at":"2027-01-01T00:00:00Z","holdReason":"conflicts_with_in_flight","files":["x.ts"],"conflictIssue":"HOK-9000","conflictPr":1703}'

# Stub phase_config_write_stages: verifies that the launch override is passed
# through and writes a canonical contract file so downstream assertions can
# read it, exercising the recorder's failure path when the stub fails.
phase_config_write_stages() {
  local fd="$1"; shift
  local payload=""
  while (( $# > 0 )); do
    case "$1" in
      --launch-override) payload="$2"; shift 2 ;;
      *) shift ;;
    esac
  done
  [[ -n "$payload" ]] || return 1
  # Write a minimal phase-config.json with the override at the top level.
  jq -n --argjson lo "$payload" '{resolvedAt:"2027-01-01T00:00:00Z",launchOverride:$lo}' \
    > "$fd/.phase-config.json" || return 1
}

if wavemill_record_launch_override "$FEATURE_DIR" "$OVERRIDE_JSON"; then
  pass "record returns success when contract write succeeds"
else
  fail "record returns success when contract write succeeds"
fi

if [[ -f "$FEATURE_DIR/.phase-config.json" ]]; then
  pass "phase-config.json written via contract writer"
else
  fail "phase-config.json written via contract writer"
fi
STORED_LO=$(jq -c '.launchOverride // empty' "$FEATURE_DIR/.phase-config.json" 2>/dev/null || printf '')
EXPECTED_LO=$(jq -c . <<<"$OVERRIDE_JSON")
if [[ "$STORED_LO" == "$EXPECTED_LO" ]]; then
  pass "launchOverride persisted at phase-config top level"
else
  fail "launchOverride persisted (got '$STORED_LO')"
fi

if [[ -f "$FEATURE_DIR/.operator-events.jsonl" ]]; then
  pass "operator-events.jsonl appended"
else
  fail "operator-events.jsonl appended"
fi
EVENT_KIND=$(jq -r '.command // empty' "$FEATURE_DIR/.operator-events.jsonl")
if [[ "$EVENT_KIND" == "launch-override" ]]; then
  pass "operator event kind=launch-override"
else
  fail "operator event kind=launch-override (got '$EVENT_KIND')"
fi

echo ""
echo "=== record refuses to mkdir a missing feature dir (Blocker 2) ==="
MISSING_DIR="$TMP_DIR/worktree-never-created/features/slug"
if wavemill_record_launch_override "$MISSING_DIR" "$OVERRIDE_JSON" 2>/dev/null; then
  fail "missing feature dir: recorder must not succeed"
else
  pass "missing feature dir: recorder refuses without creating it"
fi
if [[ ! -e "$TMP_DIR/worktree-never-created" ]]; then
  pass "missing feature dir: worktree dir not pre-created"
else
  fail "missing feature dir: recorder leaked a directory"
fi

echo ""
echo "=== stage + flush apply the override after the worktree exists ==="
STAGE_FEATURE_DIR="$TMP_DIR/staged-worktree/features/slug"
export WAVEMILL_PENDING_LAUNCH_OVERRIDES_FILE="$TMP_DIR/pending.jsonl"
: > "$WAVEMILL_PENDING_LAUNCH_OVERRIDES_FILE"
wavemill_stage_launch_override "HOK-9003" "$OVERRIDE_JSON"
if [[ -s "$WAVEMILL_PENDING_LAUNCH_OVERRIDES_FILE" ]] \
    && [[ ! -e "$TMP_DIR/staged-worktree" ]]; then
  pass "stage: wrote pending entry without pre-creating the worktree"
else
  fail "stage: pending entry or worktree state wrong"
fi
# Simulate the startup runner creating the worktree + feature dir, then flush.
mkdir -p "$STAGE_FEATURE_DIR"
wavemill_flush_pending_launch_override "$STAGE_FEATURE_DIR" "HOK-9003"
if [[ -f "$STAGE_FEATURE_DIR/.phase-config.json" ]] \
    && [[ -f "$STAGE_FEATURE_DIR/.operator-events.jsonl" ]]; then
  pass "flush: contract and event written after feature dir exists"
else
  fail "flush: contract and event written after feature dir exists"
fi
if [[ ! -s "$WAVEMILL_PENDING_LAUNCH_OVERRIDES_FILE" ]]; then
  pass "flush: pending entry consumed"
else
  fail "flush: pending entry consumed"
fi
unset WAVEMILL_PENDING_LAUNCH_OVERRIDES_FILE

echo ""
echo "=== rb-0d7019dfc1f1: log when hold data is unavailable ==="
HOLD_LOG="$TMP_DIR/hold-log.txt"
OUT=$(LOG_SINK="$HOLD_LOG" \
  wavemill_gate_held_selection interactive 0 HOK-9001 HOK-9003 </dev/null 2>/dev/null)
APPROVED=$(printf '%s' "$OUT" | tr '\n' ',' | sed 's/,$//')
if [[ "$APPROVED" == "HOK-9001,HOK-9003" ]]; then
  pass "unset hold map: every ID passes through unchecked"
else
  fail "unset hold map: every ID passes through (got '$APPROVED')"
fi
if grep -qF '[launch-override] hold data unavailable for HOK-9001; launching without hold check' "$HOLD_LOG" \
    && grep -qF '[launch-override] hold data unavailable for HOK-9003; launching without hold check' "$HOLD_LOG"; then
  pass "unset hold map: diagnostic logged for each ID"
else
  fail "unset hold map: diagnostic logged for each ID"
  cat "$HOLD_LOG"
fi
HOLD_LOG2="$TMP_DIR/hold-log-2.txt"
OUT=$(WAVEMILL_HELD_DETAILS_JSON='not json at all {' LOG_SINK="$HOLD_LOG2" \
  wavemill_gate_held_selection interactive 0 HOK-9001 </dev/null 2>/dev/null)
APPROVED=$(printf '%s' "$OUT" | tr '\n' ',' | sed 's/,$//')
if [[ "$APPROVED" == "HOK-9001" ]] \
    && grep -qF '[launch-override] hold data unavailable for HOK-9001; launching without hold check' "$HOLD_LOG2"; then
  pass "malformed hold map: diagnostic logged and ID launched"
else
  fail "malformed hold map: diagnostic logged and ID launched"
fi

echo ""
echo "=== rb-0ae70a10a0cd: concurrent flush preserves every entry ==="
# Simulate two concurrent startup workers: worker A flushes HOK-9003,
# worker B flushes HOK-9004. Without per-worker temp files and a lock, one
# worker's rewrite silently overwrites the other (both used $$ = parent
# shell PID). With the fix, each worker sees their entry applied and the
# pending file drains to empty.
export WAVEMILL_PENDING_LAUNCH_OVERRIDES_FILE="$TMP_DIR/pending-race.jsonl"
: > "$WAVEMILL_PENDING_LAUNCH_OVERRIDES_FILE"
OVERRIDE_9003=$(jq -cn --arg i HOK-9003 '{issue:$i,source:"interactive",answer:"y",at:"2027-01-01T00:00:00Z",holdReason:"conflicts_with_in_flight",files:["a.ts"],conflictIssue:"HOK-9000",conflictPr:1703}')
OVERRIDE_9004=$(jq -cn --arg i HOK-9004 '{issue:$i,source:"interactive",answer:"y",at:"2027-01-01T00:00:00Z",holdReason:"conflicts_with_in_flight",files:["b.ts"],conflictIssue:"HOK-9000",conflictPr:1703}')
printf '%s\n%s\n' "$OVERRIDE_9003" "$OVERRIDE_9004" > "$WAVEMILL_PENDING_LAUNCH_OVERRIDES_FILE"
RACE_DIR_A="$TMP_DIR/race-a/features/a"
RACE_DIR_B="$TMP_DIR/race-b/features/b"
mkdir -p "$RACE_DIR_A" "$RACE_DIR_B"
( wavemill_flush_pending_launch_override "$RACE_DIR_A" "HOK-9003" ) &
PID_A=$!
( wavemill_flush_pending_launch_override "$RACE_DIR_B" "HOK-9004" ) &
PID_B=$!
wait "$PID_A" "$PID_B"
if [[ -f "$RACE_DIR_A/.phase-config.json" ]] && [[ -f "$RACE_DIR_B/.phase-config.json" ]]; then
  pass "concurrent flush: both tasks recorded their override"
else
  fail "concurrent flush: both tasks recorded their override"
  ls -la "$RACE_DIR_A" "$RACE_DIR_B" 2>/dev/null
fi
if [[ ! -s "$WAVEMILL_PENDING_LAUNCH_OVERRIDES_FILE" ]]; then
  pass "concurrent flush: pending file drained"
else
  fail "concurrent flush: pending file drained (remaining: $(cat "$WAVEMILL_PENDING_LAUNCH_OVERRIDES_FILE"))"
fi
unset WAVEMILL_PENDING_LAUNCH_OVERRIDES_FILE
unset -f phase_config_write_stages

echo ""
echo "=== Totals ==="
printf "  Passed: %d\n" "$PASS"
printf "  Failed: %d\n" "$FAIL"
(( FAIL == 0 ))
