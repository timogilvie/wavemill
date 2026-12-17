#!/usr/bin/env bash
# Golden journey: a merged task's untracked work is archived before its
# terminal row and worktree are released.
#
# Protects against losing local work when terminal cleanup archives and reaps.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then echo "SKIP terminal-merged-archive-reap journey: $reason"; exit 0; fi

ISSUE="JRN-1"
export FAKE_AGENT_SCRIPT_DIR
FAKE_AGENT_SCRIPT_DIR="$(cd "$(dirname "$0")/fixtures/happy-path/fake-agent" && pwd)"
journey_init terminal-merged-archive-reap
fakes_linear_add_issue "$ISSUE" "Add journey output file" Todo

journey_start_monitor
journey_set_tick_budget 90
journey_wait_until "$ISSUE" 5 "backlog offers $ISSUE" journey_backlog_offers "$ISSUE"
journey_command "select 1"

phase_is() { [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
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

journey_wait_until "$ISSUE" 12 "task reaped after residue archive" journey_task_reaped "$ISSUE"

echo ""
echo "assertions:"
journey_assert_landed "$ISSUE"
archived_note="$(find "$REPO_DIR/.wavemill/evals/artifacts/$ISSUE/retired-arm-residue" -name operator-notes.txt -print -quit 2>/dev/null || true)"
journey_assert "untracked work archived before release" test -n "$archived_note"
journey_assert "cleanup did not fail the monitor step" \
  bash -c '! grep -q "Monitor step failed" "$1"' _ "$JOURNEY_TMP/logs/monitor.out"
journey_assert_no_unhandled_fake_calls

journey_finish
