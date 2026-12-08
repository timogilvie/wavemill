#!/usr/bin/env bash
# HOK-3602: settle each stage's exit — dirty-tree coding-complete path.
#
# Golden journey: a coder writes .coding-complete and exits with an uncommitted
# tracked file. The settle step archives the leftover in two monitor ticks
# (first tick: rc=2 "wait", second tick: archive + mark completed). Review then
# launches on a clean tree with no relaunch of the coder and no operator touch.
#
# Protects against:
#   - Regression to the old coding-dirty-handoff relaunch path (which this PR
#     deletes in favour of archive-on-second-tick).
#   - Publishing a dirty tree to review (the settle guard should clean it up
#     before marking coding "completed").
#   - The leftover accidentally landing on the integration branch (it must stay
#     in the archive, not in any commit).
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP stage-exit-settle journey: $reason"
  exit 0
fi

ISSUE="JRN-3602"
export FAKE_AGENT_SCRIPT_DIR
FAKE_AGENT_SCRIPT_DIR="$(cd "$(dirname "$0")/fixtures/stage-exit-settle/fake-agent" && pwd)"
# Zero grace so the settle step fires on the same tick as teardown, not 120s later.
export WAVEMILL_STAGE_SETTLE_GRACE_SECONDS=0
journey_init stage-exit-settle
fakes_linear_add_issue "$ISSUE" "Task whose coder leaves a dirty tree after coding-complete" Todo

journey_start_monitor
journey_set_tick_budget 75
journey_wait_until "$ISSUE" 5  "task offered"            journey_backlog_offers "$ISSUE"
journey_command "select 1"

phase_is()      { [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
coding_launches() { journey_agent_launch_count "$ISSUE" coding; }
agent_log_count() { grep -c "$1" "$FAKE_AGENT_LOG" 2>/dev/null || true; }

journey_wait_until "$ISSUE" 5  "task launched into planning" phase_is planning
journey_wait_until "$ISSUE" 8  "coding launched"             phase_is coding
journey_wait_until "$ISSUE" 10 "review launched"             phase_is review

# Capture the feature dir while the worktree still exists (before reaping).
FEAT_DIR="$(journey_feature_dir "$ISSUE")"
STALE_CONTEXT_PRESENT=0
[[ -f "$FEAT_DIR/.stale-artifacts-context.json" ]] && STALE_CONTEXT_PRESENT=1
RECOVERY_INSTRUCTION_ABSENT=0
[[ ! -f "$FEAT_DIR/.coding-recovery-instruction.md" ]] && RECOVERY_INSTRUCTION_ABSENT=1

journey_wait_until "$ISSUE" 15 "PR merged by tend"           journey_pr_merged
journey_wait_until "$ISSUE" 8  "task reaped after merge"     journey_task_reaped "$ISSUE"

echo ""
echo "assertions:"

journey_assert "exactly one coding launch (no dirty-handoff relaunch)" \
  test "$(coding_launches)" = "1"

journey_assert "coder left a dirty tree after .coding-complete" \
  test "$(agent_log_count "fault=dirty-tree-after-complete")" = "1"

journey_assert "settle archived the leftover (stale-artifacts-context written)" \
  test "$STALE_CONTEXT_PRESENT" = "1"

journey_assert "no coding-recovery-instruction.md (old dirty-handoff path not taken)" \
  test "$RECOVERY_INSTRUCTION_ABSENT" = "1"

journey_assert "review saw a clean tree at launch" \
  test "$(agent_log_count "phase=review issue=$ISSUE tree-at-launch=clean")/$(agent_log_count "tree-at-launch=dirty")" = "1/0"

journey_assert "leftover did NOT land on the integration branch (it was archived)" \
  bash -c '! git --git-dir "$1" show "refs/heads/$2:journey-output.txt" 2>/dev/null | grep -q "leftover $3:"' \
    _ "$FAKE_GH_ORIGIN" "$JOURNEY_INTEGRATION_BRANCH" "$ISSUE"

journey_assert_landed "$ISSUE"

journey_finish
