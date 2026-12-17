#!/usr/bin/env bash
# Golden journey: a merged task whose worktree status cannot be read is
# retained once, held quietly, and re-decided only when its condition changes.
# (HOK-3636 archives a merged task's uncommitted work and reaps it, so the
# hold now comes from the decision's remaining fail-closed case; the archive
# path has its own journey, terminal-merged-archive-reap.)
#
# Protects against: a retained terminal task that re-runs its cleanup decision
# and warns "keeping task state" on every monitor pass, or whose monitor step
# fails every pass; and against a hold that never lets go once the condition
# that caused it is gone.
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

# The worktree's status becomes unreadable the moment tend has merged the PR:
# the PR is delivered, but cleanup cannot prove what the worktree holds, so it
# must fail closed. It is broken from the after-tend hook, before the monitor
# can decide cleanup; a wait on the merge can miss that window.
wt_index=""
index_backup="$JOURNEY_TMP/worktree-index.backup"
hide_worktree_status() {
  journey_pr_merged || return 0
  [[ -f "$index_backup" ]] && return 0
  wt_index="$(git -C "$wt" rev-parse --path-format=absolute --git-path index)"
  cp "$wt_index" "$index_backup"
  printf 'unreadable index\n' > "$wt_index"
}
status_unreadable() { ! git -C "$wt" status --porcelain >/dev/null 2>&1; }
JOURNEY_AFTER_TEND=hide_worktree_status
journey_wait_until "$ISSUE" 30 "PR merged by tend" journey_pr_merged
journey_assert "the worktree status was unreadable right after the merge" status_unreadable

journey_wait_until "$ISSUE" 10 "cleanup held for the unreadable worktree" held_at_least 1
first_hold_tick="$(journey_tick)"

# Unchanged condition: three more passes decide nothing and say nothing.
journey_wait_until "$ISSUE" 4 "three quiet passes" ticks_passed $(( first_hold_tick + 3 ))
journey_assert "the hold is announced once while it stands" test "$(held_count)" = "1"
journey_assert "the worktree is preserved" test -d "$wt"
journey_assert "the task row is kept" test -n "$(journey_task_field "$ISSUE" slug)"

# The recheck deadline is the one thing that changes: exactly one new decision.
journey_wait_until "$ISSUE" 8 "re-decided at the recheck deadline" held_at_least 2
second_hold_tick="$(journey_tick)"
journey_wait_until "$ISSUE" 4 "two quiet passes" ticks_passed $(( second_hold_tick + 2 ))
journey_assert "one re-decision per deadline, not one per pass" test "$(held_count)" = "2"
journey_assert "the worktree survived the re-decision" test -d "$wt"

# The condition itself changes: the status is readable again, so the next
# decision reaps.
cp "$index_backup" "$wt_index"
journey_wait_until "$ISSUE" 12 "task reaped once the worktree is readable" journey_task_reaped "$ISSUE"

echo ""
echo "assertions:"
journey_assert_landed "$ISSUE"
journey_assert "a held verdict never failed the monitor step" test "$(mill_log_count "Monitor step failed")" = "0"
journey_assert "no hold was announced after the status was readable" test "$(held_count)" = "2"
journey_assert_no_unhandled_fake_calls

journey_finish
