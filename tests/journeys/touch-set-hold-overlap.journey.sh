#!/usr/bin/env bash
# Golden journey (HOK-3808): both sides of a hold pass the same path filter,
# and the held line names only the overlap.
#
# JRN-1 is an in-flight, zero-commit coding task whose plan declares
# config/shared-file.ts, journey-output.txt, package-lock.json and
# pnpm-lock.yaml. Two backlog candidates (JRN-2, JRN-3) each predict only a
# lock file JRN-1 also declares — a real, tracked file, but one the lock-file
# rule excludes from the overlap on both the candidate and in-flight sides
# (HOK-3808 Design §4/§5). They launch together from one operator selection,
# never held. A third candidate (JRN-4) predicts config/shared-file.ts, a
# genuine overlap with JRN-1: it is held, and the hold names exactly that one
# file — not JRN-1's whole declared scope (the pre-fix union bug) and not a
# "(+N more)" summary over more than the true overlap.
set -euo pipefail
source "$(dirname "$0")/harness.sh"
reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP touch-set-hold-overlap journey: $reason"
  exit 0
fi

IN_FLIGHT="JRN-1"
LOCK_A="JRN-2"
LOCK_B="JRN-3"
OVERLAP="JRN-4"
SHARED_FILE="config/shared-file.ts"
FIXTURES="$(cd "$(dirname "$0")/fixtures/touch-set-hold-overlap" && pwd)"
export FAKE_AGENT_SCRIPT_DIR="$FIXTURES/fake-agent"
JOURNEY_MAX_PARALLEL=3
journey_init touch-set-hold-overlap
export JOURNEY_CODER_RELEASE_FILE="$JOURNEY_TMP/release-coder"
tmux set-environment -g JOURNEY_CODER_RELEASE_FILE "$JOURNEY_CODER_RELEASE_FILE"

# The shared file and both lock files are real, tracked repo paths (HOK-3808:
# a lock file is ignored because it is named, not because it is absent).
(
  cd "$REPO_DIR"
  mkdir -p config
  printf 'export const shared = 1;\n' > "$SHARED_FILE"
  printf '{}\n' > package-lock.json
  printf 'lockfileVersion: 1\n' > pnpm-lock.yaml
  git add "$SHARED_FILE" package-lock.json pnpm-lock.yaml
  git commit -q -m "shared file and lock files"
  git push -q origin main "main:$JOURNEY_INTEGRATION_BRANCH"
)
fakes_linear_add_issue_from_file "$FIXTURES/task-in-flight.json"
fakes_linear_add_issue_from_file "$FIXTURES/task-lock-a.json"
fakes_linear_add_issue_from_file "$FIXTURES/task-lock-b.json"
fakes_linear_add_issue_from_file "$FIXTURES/task-real-overlap.json"
journey_write_monitor_env
printf 'PROJECT_NAME=Journey\n' >> "$MONITOR_ENV"
PICKER_OUT="$(journey_dashboard_frame_path)"

# The numbered picker index a task currently holds, read from the latest
# rendered frame (frames only append, so the last match is the live one).
picker_index_of() {
  grep -nE "[0-9]+\. $1 - " "$PICKER_OUT" 2>/dev/null | tail -1 | sed -E 's/^[0-9]+: *([0-9]+)\..*/\1/'
}
# Picker frames printed after byte <offset>: "offered", or "held<TAB>reason"
# for the task's latest verdict in that window — same convention as
# in-flight-declared-scope-hold.journey.sh's candidate_verdicts/latest_verdict.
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
# True when <id> never appeared as a held entry in frames after <offset>.
never_held_since() { ! verdicts_since "$1" "$2" | grep -q '^held'; }

journey_start_monitor
journey_set_tick_budget 150
journey_wait_until "$IN_FLIGHT" 5 "backlog offers $IN_FLIGHT" journey_backlog_offers "$IN_FLIGHT"
idx="$(picker_index_of "$IN_FLIGHT")"
journey_command "select $idx"
phase_is() { [[ "$(journey_task_field "$1" phase)" == "$2" ]]; }
journey_wait_until "$IN_FLIGHT" 8 "$IN_FLIGHT enters planning" phase_is "$IN_FLIGHT" planning
journey_wait_until "$IN_FLIGHT" 12 "$IN_FLIGHT enters coding" phase_is "$IN_FLIGHT" coding

feature_dir="$(journey_feature_dir "$IN_FLIGHT")"
touch_set_cached() { jq -e '.detail.files | type == "array"' "$feature_dir/.in-flight-touch-set-result.json" >/dev/null 2>&1; }
journey_wait_until "$IN_FLIGHT" 20 "$IN_FLIGHT's in-flight touch set is cached" touch_set_cached
# The lock-file rule (HOK-3808 §4) strips package-lock.json/pnpm-lock.yaml
# from the in-flight side's own recorded scope, the same way it strips them
# from a candidate's predicted touch set below — a lock file is never "real
# work" for either side of the overlap check.
journey_assert "$IN_FLIGHT's declared scope keeps the real shared file, drops both lock files" \
  journey_jq_true --arg a "$SHARED_FILE" --arg b "package-lock.json" --arg c "pnpm-lock.yaml" \
  '.detail.declaredFiles | index($a) != null and index($b) == null and index($c) == null' \
  "$feature_dir/.in-flight-touch-set-result.json"
# Frames before this point can still show JRN-1's touch set as unknown (its
# worktree/job had not resolved yet), which conservatively holds everything —
# a different, unrelated behavior from the lock-file rule this journey is
# about. Only frames from here on reflect JRN-1's real, resolved touch set.
resolved_offset="$(picker_offset)"

journey_wait_until "$LOCK_A" 20 "backlog offers $LOCK_A (lock-file-only sharer)" journey_backlog_offers "$LOCK_A"
journey_wait_until "$LOCK_B" 20 "backlog offers $LOCK_B (lock-file-only sharer)" journey_backlog_offers "$LOCK_B"

overlap_held() {
  local v
  v="$(latest_verdict_since "$OVERLAP" "$resolved_offset")"
  [[ "$v" == held*"shares $SHARED_FILE"*"with $IN_FLIGHT"* ]]
}
journey_wait_until "$OVERLAP" 20 "$OVERLAP is held naming the real overlap" overlap_held
held_reason="$(latest_verdict_since "$OVERLAP" "$resolved_offset")"
journey_assert "held reason does not pad with (+N more)" bash -c '[[ "$1" != *"(+"* ]]' _ "$held_reason"

# One operator action launches both lock-file-only sharers together: read
# both indices from the same snapshot and select them in a single command,
# so neither read races the other's renumbering of the list.
idx_a="$(picker_index_of "$LOCK_A")"
idx_b="$(picker_index_of "$LOCK_B")"
journey_command "select $idx_a $idx_b"
journey_wait_until "$LOCK_A" 10 "$LOCK_A enters planning" phase_is "$LOCK_A" planning
journey_wait_until "$LOCK_B" 10 "$LOCK_B enters planning" phase_is "$LOCK_B" planning

echo ""
echo "assertions:"
journey_assert "the lock-file-only sharer $LOCK_A was never held" never_held_since "$LOCK_A" "$resolved_offset"
journey_assert "the lock-file-only sharer $LOCK_B was never held" never_held_since "$LOCK_B" "$resolved_offset"
journey_assert "$OVERLAP is still held after both lock-file sharers launched" overlap_held

touch "$JOURNEY_CODER_RELEASE_FILE"
journey_wait_until "$IN_FLIGHT" 30 "$IN_FLIGHT's PR merged by tend" journey_pr_merged
# Not journey_task_reaped: JRN-2/JRN-3 are deliberately left awaiting plan
# approval (their own completion is out of scope here), so freeSlots never
# returns to JOURNEY_MAX_PARALLEL. A settled run leaves the in-flight pool
# as soon as it is done/merged, before its row physically reaps.
in_flight_settled() { local s; s="$(journey_task_field "$IN_FLIGHT" status)"; [[ "$s" == "merged" || "$s" == "completed" ]]; }
journey_wait_until "$IN_FLIGHT" 12 "$IN_FLIGHT settles (done/merged)" in_flight_settled
overlap_offered() { [[ "$(latest_verdict_since "$OVERLAP" "$resolved_offset")" == "offered" ]]; }
journey_wait_until "$OVERLAP" 20 "$OVERLAP is offered once $IN_FLIGHT is no longer in flight" overlap_offered
journey_finish
