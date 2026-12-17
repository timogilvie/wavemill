#!/usr/bin/env bash
# HOK-3633: stage-exit leftover relaunch — commit path.
#
# Golden journey: a coder writes .coding-complete and exits with an uncommitted
# tracked file (leftover). The settle step returns rc=2; the monitor calls
# _coding_leftover_relaunch, which removes .coding-complete, sets stage to
# running, and launches the coder again with a remediation prompt. The
# relaunched coder commits the leftover and exits clean. The settle step sees an
# empty tree and rc=0. Review launches on the full diff (both commits).
#
# Protects against:
#   - Regression to archiving-without-relaunching (HOK-3633 root cause).
#   - The leftover being lost (it must land in a commit, not an archive).
#   - Review seeing a dirty tree or only the first commit.
#   - Infinite relaunch loop (second dirty exit would archive via bucket
#     exhaustion; that path is covered by stage-exit-settle.journey.sh).
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP stage-exit-leftover-relaunch journey: $reason"
  exit 0
fi

ISSUE="JRN-3633"
export FAKE_AGENT_SCRIPT_DIR
FAKE_AGENT_SCRIPT_DIR="$(cd "$(dirname "$0")/fixtures/stage-exit-leftover-relaunch/fake-agent" && pwd)"
# Zero grace so the settle step fires on the same tick as teardown, not 120s later.
export WAVEMILL_STAGE_SETTLE_GRACE_SECONDS=0
journey_init stage-exit-leftover-relaunch
fakes_linear_add_issue "$ISSUE" "Task whose coder leaves a leftover that the relaunch commits" Todo

journey_start_monitor
journey_set_tick_budget 90
journey_wait_until "$ISSUE" 5  "task offered"            journey_backlog_offers "$ISSUE"
journey_command "select 1"

phase_is()      { [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
coding_launches() { journey_agent_launch_count "$ISSUE" coding; }
agent_log_count() { grep -c "$1" "$FAKE_AGENT_LOG" 2>/dev/null || true; }

journey_wait_until "$ISSUE" 5  "task launched into planning" phase_is planning
journey_wait_until "$ISSUE" 8  "coding launched"             phase_is coding
journey_wait_until "$ISSUE" 15 "review launched after relaunch" phase_is review

# Capture the feature dir while the worktree still exists (before reaping).
FEAT_DIR="$(journey_feature_dir "$ISSUE")"
STALE_CONTEXT_PRESENT=0
[[ -f "$FEAT_DIR/.stale-artifacts-context.json" ]] && STALE_CONTEXT_PRESENT=1

journey_wait_until "$ISSUE" 15 "PR merged by tend"           journey_pr_merged
journey_wait_until "$ISSUE" 8  "task reaped after merge"     journey_task_reaped "$ISSUE"

echo ""
echo "assertions:"

journey_assert "two coding launches: initial + leftover-relaunch" \
  test "$(coding_launches)" = "2"

journey_assert "first coder left a dirty tree after .coding-complete" \
  test "$(agent_log_count "run=1 fault=dirty-tree-after-complete")" = "1"

journey_assert "relaunched coder committed the leftover" \
  test "$(agent_log_count "run=2 leftover-committed=true")" = "1"

journey_assert "leftover was committed — no archive written (stale-artifacts-context absent)" \
  test "$STALE_CONTEXT_PRESENT" = "0"

journey_assert "review saw a clean tree at launch" \
  test "$(agent_log_count "phase=review issue=$ISSUE tree-at-launch=clean")/$(agent_log_count "tree-at-launch=dirty")" = "1/0"

journey_assert "leftover DID land on the integration branch (committed, not archived)" \
  bash -c 'git --git-dir "$1" show "refs/heads/$2:journey-output.txt" 2>/dev/null | grep -q "leftover $3: not yet committed"' \
    _ "$FAKE_GH_ORIGIN" "$JOURNEY_INTEGRATION_BRANCH" "$ISSUE"

journey_assert_landed "$ISSUE"

journey_finish
