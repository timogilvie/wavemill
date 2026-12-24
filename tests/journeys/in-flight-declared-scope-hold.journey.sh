#!/usr/bin/env bash
# Golden journey (HOK-3660): a task that has entered coding and not committed
# yet still owns the files its plan declares. A backlog candidate that shares
# one stays held from the planning→coding handoff until the task's PR merges,
# and is offered afterwards.
#
# Replays 2026-12-12: HOK-3642's touch set was recorded as known and empty at
# the handoff, and the picker offered HOK-3604, which shared a declared file.
set -euo pipefail
source "$(dirname "$0")/harness.sh"
reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP in-flight-declared-scope-hold journey: $reason"
  exit 0
fi

ISSUE="JRN-1"
CANDIDATE="JRN-2"
# The hold reason names the in-flight task's first file, so this one sorts
# before journey-output.txt.
SHARED_FILE="config/shared-file.ts"
FIXTURES="$(cd "$(dirname "$0")/fixtures/in-flight-declared-scope-hold" && pwd)"
export FAKE_AGENT_SCRIPT_DIR="$FIXTURES/fake-agent"
JOURNEY_MAX_PARALLEL=2
journey_init in-flight-declared-scope-hold
export JOURNEY_CODER_RELEASE_FILE="$JOURNEY_TMP/release-coder"
# journey_init already started the world's tmux server; its panes read this.
tmux set-environment -g JOURNEY_CODER_RELEASE_FILE "$JOURNEY_CODER_RELEASE_FILE"

# The shared file is tracked, so the candidate's prediction resolves to it.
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
# A named project gives the planner its on-disk cache of candidate touch sets.
printf 'PROJECT_NAME=Journey\n' >> "$MONITOR_ENV"
PICKER_OUT="$(journey_dashboard_frame_path)"

# Picker frames printed after byte <offset>, one tab-separated verdict each:
# "offered", or "held<TAB><reason>", for the candidate.
candidate_verdicts() {
  tail -c "+$(( $1 + 1 ))" "$PICKER_OUT" | awk -v id="$CANDIDATE" '
    /Launch next \(/ { section = "offered"; next }
    /Held: shares files/ { section = "held"; next }
    /Held: |Not yet analysed|Needs Triage|Next tasks/ { section = "other"; next }
    reason_next { reason_next = 0; sub(/^ +/, ""); print "held\t" $0; next }
    index($0, ". " id " - ") {
      if (section == "offered") print "offered"
      else if (section == "held") reason_next = 1
    }'
}
picker_offset() { wc -c < "$PICKER_OUT" | tr -d ' '; }
latest_verdict() { candidate_verdicts "$1" | tail -1; }

journey_start_monitor
journey_set_tick_budget 120
journey_wait_until "$ISSUE" 5 "backlog offers task" journey_backlog_offers "$ISSUE"
candidate_predicted() {
  jq -e --arg id "$CANDIDATE" --arg f "$SHARED_FILE" '.touchSets[$id].entries | any(.path == $f)' \
    "$REPO_DIR"/.wavemill/cache/task-dependency-plans/*.json >/dev/null 2>&1
}
journey_wait_until "$ISSUE" 30 "candidate touch set is predicted" candidate_predicted
journey_command "select 1"
phase_is() { [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
journey_wait_until "$ISSUE" 8 "task enters planning" phase_is planning
journey_wait_until "$ISSUE" 12 "task enters coding" phase_is coding

handoff="$(picker_offset)"
feature_dir="$(journey_feature_dir "$ISSUE")"
worktree="$(journey_task_field "$ISSUE" worktree)"
candidate_held_by_file() {
  [[ "$(latest_verdict "$handoff")" == held*"shares $SHARED_FILE"*"with $ISSUE"* ]]
}
journey_wait_until "$ISSUE" 15 "candidate held by the declared file" candidate_held_by_file
settled_tick=$(( $(journey_tick) + 4 ))
ticks_passed() { (( $(journey_tick) >= settled_tick )); }
journey_wait_until "$ISSUE" 6 "coder stays uncommitted for more ticks" ticks_passed
journey_assert "task is still coding" phase_is coding
journey_assert "task has zero commits" \
  test "$(git -C "$worktree" rev-list --count "origin/$JOURNEY_INTEGRATION_BRANCH..HEAD")" = 0
journey_assert "touch set is the declared scope with an empty diff" \
  journey_jq_true --arg f "$SHARED_FILE" '.detail | .declaredSource == "contract" and .diffFiles == [] and (.files | index($f) != null)' \
  "$feature_dir/.in-flight-touch-set-result.json"
journey_assert "candidate is still held" candidate_held_by_file

touch "$JOURNEY_CODER_RELEASE_FILE"
journey_wait_until "$ISSUE" 60 "PR merged by tend" journey_pr_merged
journey_assert "candidate was never offered before the merge" \
  test "$(candidate_verdicts "$handoff" | grep -c '^offered' || true)" = 0
merged="$(picker_offset)"
journey_wait_until "$ISSUE" 12 "task reaped" journey_task_reaped "$ISSUE"
candidate_offered() { [[ "$(latest_verdict "$merged")" == "offered" ]]; }
journey_wait_until "$ISSUE" 15 "candidate is offered after the merge" candidate_offered
journey_assert_landed "$ISSUE"
journey_finish
