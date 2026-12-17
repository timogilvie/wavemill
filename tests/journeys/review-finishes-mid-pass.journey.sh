#!/usr/bin/env bash
# Golden journey (HOK-3679): the reviewer records its verdict after the monitor
# took its per-pass review-gate snapshot and before the monitor reaches the
# task in that pass. The head is reviewed once, and the task merges with no
# operator touch.
#
# Protects against: a stale snapshot read as "no evidence" or as an
# infrastructure failure, which launched a second review at a head that already
# had a verdict (2026-12-14: verdict 18:24:29, duplicate launch 18:25:11).
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP review-finishes-mid-pass journey: $reason"
  exit 0
fi

ISSUE="JRN-3679"
FIXTURE_DIR="$(cd "$(dirname "$0")/fixtures/review-finishes-mid-pass" && pwd)"
# Before journey_init: the tmux server (and so every agent pane) inherits the
# environment at init.
export FAKE_AGENT_SCRIPT_DIR="$FIXTURE_DIR/fake-agent"
export REVIEW_GATE_CLI_PATH="$FIXTURE_DIR/review-gate-cli.ts"
journey_init review-finishes-mid-pass
export JOURNEY_INSTALL_DIR
fakes_linear_add_issue "$ISSUE" "Review that finishes mid-pass" Todo

phase_is() { [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
finished_mid_pass() { [[ -f "$FAKE_ROOT/review-finished-mid-pass" ]]; }

journey_set_approval_budget 1
journey_start_monitor
journey_set_tick_budget 70
journey_wait_until "$ISSUE" 5  "backlog offers $ISSUE" journey_backlog_offers "$ISSUE"
journey_command "select 1"
journey_wait_until "$ISSUE" 5  "task launched into planning" phase_is planning
journey_wait_until "$ISSUE" 8  "coding launched" phase_is coding
journey_wait_until "$ISSUE" 8  "review launched" phase_is review
journey_wait_until "$ISSUE" 8  "review finished after the pass snapshot" finished_mid_pass
journey_wait_until "$ISSUE" 20 "PR merged by tend" journey_pr_merged
journey_wait_until "$ISSUE" 8  "task reaped after merge" journey_task_reaped "$ISSUE"

echo ""
echo "assertions:"
journey_assert "the reviewed head got exactly one review" \
  test "$(journey_agent_launch_count "$ISSUE" review)" = "1"
journey_assert "zero operator touches beyond the workflow's plan approval" \
  test "$(journey_approval_count)" = "1"
journey_assert_landed "$ISSUE"
journey_assert_session_ownership "$ISSUE" planning coding review

journey_finish
