#!/usr/bin/env bash
# Golden journey: a merged task whose worktree still holds uncommitted work is
# retained once, held quietly, and re-decided only when its condition changes.
#
# Protects against: a retained terminal task that re-runs its cleanup decision
# and warns "keeping task state" on every monitor pass, or whose monitor step
# fails every pass; and against a hold that never lets go once the work that
# caused it is gone.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then echo "SKIP held-cleanup-verdict journey: $reason"; exit 0; fi

ISSUE="JRN-1"
export FAKE_AGENT_SCRIPT_DIR
FAKE_AGENT_SCRIPT_DIR="$(cd "$(dirname "$0")/fixtures/happy-path/fake-agent" && pwd)"
# Five monitor ticks (the tick clock runs 60s per pass) between rechecks.
export WAVEMILL_RETAINED_CHECK_INTERVAL_SECONDS=300
journey_init held-cleanup-verdict
fakes_linear_add_issue "$ISSUE" "Add journey output file" Todo

journey_start_monitor
journey_set_tick_budget 90
journey_wait_until "$ISSUE" 5 "backlog offers $ISSUE" journey_backlog_offers "$ISSUE"
journey_command "select 1"

phase_is() { [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
mill_log_count() {
  sed 's/\x1b\[[0-9;]*[A-Za-z]//g' "$JOURNEY_TMP/logs/monitor.out" "$JOURNEY_TMP/logs/status.log" 2>/dev/null \
    | grep -c "$1" || true
}
held_count() { mill_log_count "$ISSUE cleanup held"; }
held_at_least() { (( $(held_count) >= $1 )); }
ticks_passed() { (( $(journey_tick) >= $1 )); }

journey_wait_until "$ISSUE" 5  "task launched into planning" phase_is planning
journey_wait_until "$ISSUE" 8  "review launched"             phase_is review

slug="$(journey_task_field "$ISSUE" slug)"
wt="$(journey_task_field "$ISSUE" worktree)"
wt="${wt:-$WORKTREE_ROOT/$slug}"

# Uncommitted work appears in the worktree after Ready passed and before tend
# merges: the PR is delivered, the worktree is not safe to delete. The harness
# runs tend in the same step that first sees the ready handoff, so the work is
# left from its before-first-tend hook; a wait on the handoff state can miss it.
leave_uncommitted_work() { printf 'not committed anywhere\n' > "$wt/operator-notes.txt"; }
JOURNEY_BEFORE_FIRST_TEND=leave_uncommitted_work
journey_wait_until "$ISSUE" 30 "PR merged by tend" journey_pr_merged
journey_assert "the uncommitted work was in place before the merge" test -f "$wt/operator-notes.txt"

journey_wait_until "$ISSUE" 10 "cleanup held for the uncommitted work" held_at_least 1
first_hold_tick="$(journey_tick)"

# Unchanged condition: three more passes decide nothing and say nothing.
journey_wait_until "$ISSUE" 4 "three quiet passes" ticks_passed $(( first_hold_tick + 3 ))
journey_assert "the hold is announced once while it stands" test "$(held_count)" = "1"
journey_assert "the uncommitted work is preserved" test -f "$wt/operator-notes.txt"
journey_assert "the task row is kept" test -n "$(journey_task_field "$ISSUE" slug)"

# The recheck deadline is the one thing that changes: exactly one new decision.
journey_wait_until "$ISSUE" 8 "re-decided at the recheck deadline" held_at_least 2
second_hold_tick="$(journey_tick)"
journey_wait_until "$ISSUE" 4 "two quiet passes" ticks_passed $(( second_hold_tick + 2 ))
journey_assert "one re-decision per deadline, not one per pass" test "$(held_count)" = "2"
journey_assert "the uncommitted work survived the re-decision" test -f "$wt/operator-notes.txt"

# The condition itself changes: the work is gone, so the next decision reaps.
rm -f "$wt/operator-notes.txt"
journey_wait_until "$ISSUE" 12 "task reaped once the worktree is clean" journey_task_reaped "$ISSUE"

echo ""
echo "assertions:"
journey_assert_landed "$ISSUE"
journey_assert "a held verdict never failed the monitor step" test "$(mill_log_count "Monitor step failed")" = "0"
journey_assert "no hold was announced after the work was gone" test "$(held_count)" = "2"
journey_assert_no_unhandled_fake_calls

journey_finish
