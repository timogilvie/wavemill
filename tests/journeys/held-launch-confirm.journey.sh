#!/usr/bin/env bash
# Golden journey (HOK-3309): a hand-launched held task is refused by the
# command-file gate unless the line carries --force; --force launches the
# task and records the operator-accepted override on the persisted launch
# contract (.phase-config.json) via the existing contract writer, together
# with a `launch-override` operator event — without the recorder
# pre-creating the task's worktree directory (Blocker 2).
set -euo pipefail
source "$(dirname "$0")/harness.sh"
reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP held-launch-confirm journey: $reason"
  exit 0
fi

IN_FLIGHT="JRN-1"
CANDIDATE="JRN-2"
SHARED_FILE="config/shared-file.ts"
FIXTURES="$(cd "$(dirname "$0")/fixtures/held-launch-confirm" && pwd)"
export FAKE_AGENT_SCRIPT_DIR="$FIXTURES/fake-agent"
JOURNEY_MAX_PARALLEL=2
journey_init held-launch-confirm
export JOURNEY_CODER_RELEASE_FILE="$JOURNEY_TMP/release-coder"
tmux set-environment -g JOURNEY_CODER_RELEASE_FILE "$JOURNEY_CODER_RELEASE_FILE"

(
  cd "$REPO_DIR"
  mkdir -p config
  printf 'export const shared = 1;\n' > "$SHARED_FILE"
  git add "$SHARED_FILE"
  git commit -q -m "shared file"
  git push -q origin main "main:$JOURNEY_INTEGRATION_BRANCH"
)
fakes_linear_add_issue_from_file "$FIXTURES/task-a.json"
fakes_linear_add_issue_from_file "$FIXTURES/task-b.json"
journey_write_monitor_env
printf 'PROJECT_NAME=Journey\n' >> "$MONITOR_ENV"
PICKER_OUT="$(journey_dashboard_frame_path)"
MILL_LOG="$JOURNEY_TMP/logs/monitor.out"

picker_index_of() {
  grep -nE "[0-9]+\. $1 - " "$PICKER_OUT" 2>/dev/null | tail -1 | sed -E 's/^[0-9]+: *([0-9]+)\..*/\1/'
}
picker_offset() { wc -c < "$PICKER_OUT" | tr -d ' '; }
verdicts_since() {
  local id="$1" offset="$2"
  tail -c "+$(( offset + 1 ))" "$PICKER_OUT" | awk -v id="$id" '
    /Launch next \(/ { section = "offered"; next }
    /Held: shares files/ { section = "held"; next }
    /Held: |Not yet analysed|Needs Triage|Next tasks/ { section = "other"; next }
    reason_next { reason_next = 0; sub(/^ +/, ""); print "held\t" $0; next }
    index($0, ". " id " - ") {
      if (section == "offered") print "offered"
      else if (section == "held") reason_next = 1
    }'
}
latest_verdict_since() { verdicts_since "$1" "$2" | tail -1; }

journey_start_monitor
journey_set_tick_budget 150
journey_wait_until "$IN_FLIGHT" 5 "backlog offers $IN_FLIGHT" journey_backlog_offers "$IN_FLIGHT"

idx="$(picker_index_of "$IN_FLIGHT")"
journey_command "select $idx"
phase_is() { [[ "$(journey_task_field "$1" phase)" == "$2" ]]; }
journey_wait_until "$IN_FLIGHT" 8 "$IN_FLIGHT enters planning" phase_is "$IN_FLIGHT" planning
journey_wait_until "$IN_FLIGHT" 15 "$IN_FLIGHT enters coding" phase_is "$IN_FLIGHT" coding

in_flight_feature_dir="$(journey_feature_dir "$IN_FLIGHT")"
touch_set_cached() {
  jq -e '.detail.files | type == "array"' \
    "$in_flight_feature_dir/.in-flight-touch-set-result.json" >/dev/null 2>&1
}
journey_wait_until "$IN_FLIGHT" 30 "$IN_FLIGHT's touch set is cached" touch_set_cached

candidate_held() {
  [[ "$(latest_verdict_since "$CANDIDATE" "$resolved_offset")" \
    == held*"shares $SHARED_FILE"*"with $IN_FLIGHT"* ]]
}
resolved_offset="$(picker_offset)"
journey_wait_until "$CANDIDATE" 30 "$CANDIDATE is held naming the real overlap" candidate_held

# --- Step 1: command-file without --force refuses the held selection. ---
refusal_offset="$(wc -c < "$MILL_LOG" | tr -d ' ')"
cand_idx="$(picker_index_of "$CANDIDATE")"
journey_command "select $cand_idx"

candidate_refused() {
  tail -c "+$(( refusal_offset + 1 ))" "$MILL_LOG" \
    | grep -qE "\[launch-refusal\] $CANDIDATE is held:.*shares $SHARED_FILE.*with $IN_FLIGHT"
}
journey_wait_until "$CANDIDATE" 12 "command-file refuses held selection" candidate_refused
candidate_not_launched() { ! journey_task_field "$CANDIDATE" worktree >/dev/null 2>&1 \
  || [[ -z "$(journey_task_field "$CANDIDATE" worktree 2>/dev/null || true)" ]]; }
journey_assert "$CANDIDATE never launched without --force" candidate_not_launched

# --- Step 2: command-file with --force launches and records the override. ---
cand_idx="$(picker_index_of "$CANDIDATE")"
journey_command "select $cand_idx --force"
journey_wait_until "$CANDIDATE" 20 "$CANDIDATE enters planning after --force" \
  phase_is "$CANDIDATE" planning

candidate_feature_dir="$(journey_feature_dir "$CANDIDATE")"
launch_override_on_contract() {
  jq -e '.launchOverride.source == "command-file" and .launchOverride.answer == "--force"' \
    "$candidate_feature_dir/.phase-config.json" >/dev/null 2>&1
}
journey_wait_until "$CANDIDATE" 12 \
  "launchOverride persisted on .phase-config.json via contract writer" \
  launch_override_on_contract

operator_event_recorded() {
  [[ -f "$candidate_feature_dir/.operator-events.jsonl" ]] \
    && jq -cr 'select(.command == "launch-override") | .issue' \
      "$candidate_feature_dir/.operator-events.jsonl" 2>/dev/null \
    | grep -q "^$CANDIDATE$"
}
journey_wait_until "$CANDIDATE" 12 \
  "operator event recorded with kind launch-override" operator_event_recorded

journey_assert "launchOverride names the shared file" \
  journey_jq_true --arg f "$SHARED_FILE" \
  '.launchOverride.files | index($f) != null' \
  "$candidate_feature_dir/.phase-config.json"
journey_assert "launchOverride names the conflict issue" \
  journey_jq_true --arg issue "$IN_FLIGHT" \
  '.launchOverride.conflictIssue == $issue' \
  "$candidate_feature_dir/.phase-config.json"

# Release the coder so the in-flight task can finish; no further assertions
# are needed on JRN-1 — this journey owns the picker's held-launch contract.
touch "$JOURNEY_CODER_RELEASE_FILE"
journey_finish
