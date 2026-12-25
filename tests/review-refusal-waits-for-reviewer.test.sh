#!/usr/bin/env bash
# The review stage completes only once its reviewer settled.
#
# Replays the 2026-12-19 incident (fixture:
# tests/fixtures/incident-replay/real/hok3680-ready-verdict-refused-before-resolutions/).
# The review tool wrote a ready verdict at head d8c234c6 while two obligations
# from an earlier refusal were open. The reviewer agent records
# blockerResolutions after the tool run (review prompt step 4), but the mill
# completed the stage from the tool verdict while the agent was still working;
# the ready gate then refused the ready verdict for want of those resolutions
# and returned the task to coding, every round.
#
# The original record has no tool account. Replay the fixed write order
# with a complete tool account first and PR metadata after the reviewer settles.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
MONITOR_SCRIPT_FILE="$REPO_DIR/shared/lib/wavemill-monitor.sh"
FIXTURE_DIR="$SCRIPT_DIR/fixtures/incident-replay/real/hok3680-ready-verdict-refused-before-resolutions"
HEAD_SHA="d8c234c60284f0a5440a1be47558047dcdd75084"

PASS=0
FAIL=0
pass() { echo "  PASS  $1"; PASS=$((PASS + 1)); }
fail() { echo "  FAIL  $1"; FAIL=$((FAIL + 1)); }

TMP_ROOT="$(mktemp -d)"
trap 'rm -rf "$TMP_ROOT"' EXIT

real_tool() { (cd "$REPO_DIR" && node --experimental-strip-types --no-warnings "tools/$1" "${@:2}"); }
decide_ready() { real_tool review-gate-remediation-cli.ts decide-ready --state-dir "$1" --repo-dir "$REPO_DIR" --head-sha "$HEAD_SHA"; }
seed_state_dir() {
  local dir="$TMP_ROOT/$1"
  mkdir -p "$dir"
  cp "$FIXTURE_DIR/stage-result.json" "$dir/.review-result.json"
  cp "$FIXTURE_DIR/blocker-obligations.json" "$dir/.review-blocker-obligations.json"
  printf '%s\n' "$dir"
}
write_review_tool_account() {
  local accounts
  accounts="$(jq -c '[.[] | {id,status:(if .status == "disputed" then "withdrawn" else "fixed" end),evidence}]'     "$FIXTURE_DIR/blocker-resolutions.json")"
  node --experimental-strip-types "$REPO_DIR/tests/fakes/review-tool.ts" "$1" "$HEAD_SHA" ready '[]' "$accounts"
}
mark_completed() {
  jq '.status = "completed"' "$1/.review-result.json" > "$1/.review-result.json.tmp"
  mv "$1/.review-result.json.tmp" "$1/.review-result.json"
}

echo "=== R — incident replay through the ready gate ==="
dir="$(seed_state_dir r1)"
mark_completed "$dir"
out="$(decide_ready "$dir")"
if [[ "$(jq -r '.passes' <<<"$out")" == false && "$(jq -r '.fixableBlockers' <<<"$out")" == false \
      && "$(jq -r '.infraFailure' <<<"$out")" == true \
      && "$(jq -r '.failureCategory' <<<"$out")" == review-obligations-changed ]]; then
  pass "R1 the stale ready verdict requires fresh review without coding remediation"
else
  fail "R1 incident snapshot did not reproduce the refusal: $out"
fi
dir="$(seed_state_dir r2)"
write_review_tool_account "$dir"
mark_completed "$dir"
out="$(decide_ready "$dir")"
[[ "$(jq -r '.passes' <<<"$out")" == true ]] \
  && pass "R2 the tool account recorded with the verdict passes" \
  || fail "R2 the tool account did not clear the obligations: $out"

echo ""
echo "=== D — the review completes only from a settled disposition ==="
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
eval "$(extract_function _stage_disposition_act_now)"
eval "$(extract_function review_finished_decision)"

STATUS_LOG="$TMP_ROOT/status.log"
# shellcheck disable=SC2034 # read by the extracted monitor function
STATE_FILE="$TMP_ROOT/state.json"
STAMPS="$TMP_ROOT/stamps"
: > "$STATUS_LOG"; : > "$STAMPS"
log() { printf '%s\n' "$*" >> "$STATUS_LOG"; }
log_warn() { printf '%s\n' "$1" >> "$STATUS_LOG"; }
task_run_id() { printf 'run-1\n'; }
_stage_stamp_settled_without_result() { printf '%s\n' "$*" >> "$STAMPS"; }
# The task-recovery controller has nothing to apply; everything else is the
# real tool, so the decider and the stage-result writer run unchanged.
wavemill_run_tool() {
  case "$1" in
    task-recovery-controller.ts) printf '%s\n' '{"decision":{"action":"no-action"},"claim":{"claimed":false}}' ;;
    *) real_tool "$@" ;;
  esac
}
# The disposition is the input under test: the one stage-agent liveness answer.
DISPOSITION=""
stage_agent_disposition() { printf '%s\n' "$DISPOSITION"; }

wt="$TMP_ROOT/wt"
git init -q "$wt"
git -C "$wt" -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m c0
dir="$(seed_state_dir d)"
write_review_tool_account "$dir"
# The worktree stands at the incident head, where the tool recorded its verdict.
git() { if [[ "$*" == *"rev-parse HEAD"* ]]; then printf '%s\n' "$HEAD_SHA"; else command git "$@"; fi; }

DISPOSITION='{"kind":"in-flight","reason":"agent-working","hasCompletionArtifact":false}'
_stage_disposition_act_now HOK-FIXTURE-2 "$dir" "$wt" pane win review run-1 || true
if [[ "$(jq -r '.status' "$dir/.review-result.json")" == running ]] \
    && ! grep -q "review completed via tool verdict" "$STATUS_LOG" && [[ ! -s "$STAMPS" ]]; then
  pass "D1 an in-flight reviewer with a ready verdict at head stays running"
else
  fail "D1 the review completed while its reviewer was in flight (status=$(jq -r '.status' "$dir/.review-result.json"))"
fi

# The reviewer publishes PR text after the tool verdict and an intervening pass.
real_tool stage-result-cli.ts update "$dir" review --artifacts '{"type":"review","prTitle":"Replay","prBody":"## Summary"}'
DISPOSITION='{"kind":"settled","reason":"agent-exited","hasCompletionArtifact":false}'
_stage_disposition_act_now HOK-FIXTURE-2 "$dir" "$wt" pane win review run-1 || true
if [[ "$(jq -r '.status' "$dir/.review-result.json")" == completed ]] \
    && grep -q "review completed via tool verdict at head $HEAD_SHA" "$STATUS_LOG"; then
  pass "D2a a settled reviewer completes from the tool verdict at head"
else
  fail "D2a the settled reviewer did not complete (status=$(jq -r '.status' "$dir/.review-result.json"))"
fi
out="$(decide_ready "$dir")"
[[ "$(jq -r '.passes' <<<"$out")" == true ]] \
  && pass "D2b the tool account survives the later PR metadata write: the review passes" \
  || fail "D2b the settled review was refused: $out"

echo ""
echo "--- Results: $PASS passed, $FAIL failed ---"
(( FAIL == 0 ))
