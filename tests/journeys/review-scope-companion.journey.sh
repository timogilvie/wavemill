#!/usr/bin/env bash
# Golden journey (HOK-3545): a reviewer that edits an invariant-required
# companion file reaches its verdict in one review stage, and a plan with no
# file list is re-planned before it is offered for approval.
#
# Replays HOK-3480's loop in miniature. Its packet scoped the task in prose
# only, so the review scope guard had no declared scope; each review found a
# real gap, edited one file the branch had not touched (validators, flag
# baseline, condition reconciler, job registry), was refused, and exited
# without a verdict. Five review launches, none reached a verdict.
#
# Oracles (none of them is "the PR merged"):
#   - the first plan (no file list) was re-planned before any approval request,
#     and the operator was asked for approval exactly once;
#   - the review agent ran once and the real guard admitted the reconciler by
#     the condition-markers companion rule;
#   - coding ran once: no scope refusal sent the task back.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP review-scope-companion journey: $reason"
  exit 0
fi

ISSUE="JRN-3545"
export FAKE_AGENT_SCRIPT_DIR
FAKE_AGENT_SCRIPT_DIR="$(cd "$(dirname "$0")/fixtures/review-scope-companion/fake-agent" && pwd)"
journey_init review-scope-companion
journey_set_approval_budget 1
fakes_linear_add_issue "$ISSUE" "Add a held marker" Todo

journey_start_monitor
journey_set_tick_budget 30

phase_is() { [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }

journey_wait_until "$ISSUE" 5  "backlog offers $ISSUE" journey_backlog_offers "$ISSUE"
journey_command "select 1"
journey_wait_until "$ISSUE" 5  "task launched into planning" phase_is planning
journey_wait_until "$ISSUE" 15 "coding launched"             phase_is coding
journey_wait_until "$ISSUE" 8  "review launched"             phase_is review
journey_wait_until "$ISSUE" 30 "PR merged by tend"           journey_pr_merged
journey_wait_until "$ISSUE" 8  "task reaped after merge"     journey_task_reaped "$ISSUE"

echo ""
echo "assertions:"
journey_assert "the unlisted plan was re-planned, then the listed plan was offered" \
  bash -c 'grep -q "plan=unlisted" "$1" && grep -q "plan=listed" "$1"' _ "$FAKE_AGENT_LOG"
journey_assert "the agent CLI got exactly two planning launches (re-plan triggered)" test "$(journey_agent_launch_count "$ISSUE" planning)" = "2"
journey_assert "exactly one plan approval was requested" test "$(journey_approval_count)" = "1"
journey_assert "the review guard passed with the companion edit staged" \
  grep -q "review-guard issue=$ISSUE rc=[03]$" "$FAKE_AGENT_LOG"
journey_assert "the reconciler was admitted by the condition-markers companion rule" \
  grep -q "guard: Admitted by rule condition-markers: shared/lib/condition-reconciler.sh" "$FAKE_AGENT_LOG"
journey_assert "the agent CLI got exactly one review launch" test "$(journey_agent_launch_count "$ISSUE" review)" = "1"
journey_assert "the agent CLI got exactly one coding launch" test "$(journey_agent_launch_count "$ISSUE" coding)" = "1"
journey_assert "no review settled without a result" \
  bash -c '! grep -q "settled without a result" "$1"' _ "$JOURNEY_TMP/logs/status.log"
journey_assert "the reconciler edit landed on integration" \
  git --git-dir "$FAKE_GH_ORIGIN" cat-file -e "refs/heads/$JOURNEY_INTEGRATION_BRANCH:shared/lib/condition-reconciler.sh"
journey_assert "no operator attention needed" test "$JOURNEY_SAW_ATTENTION" = "0"
journey_assert_landed "$ISSUE"

journey_finish
