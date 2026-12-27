#!/usr/bin/env bash
# HOK-3669: a CLI stop is attributed from the owned transcript before retry.
set -euo pipefail
source "$(dirname "$0")/harness.sh"
reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then echo "SKIP coding-stop journey: $reason"; exit 0; fi
ISSUE=JRN-1
export FAKE_AGENT_SCRIPT_DIR="$JOURNEY_HARNESS_DIR/fixtures/coding-stop/fake-agent"
export WAVEMILL_CODING_OWNER_GRACE_SECONDS=0
journey_init coding-stop
journey_set_approval_budget 1
journey_set_tick_budget 120
fakes_linear_add_issue "$ISSUE" 'Add journey output file' Todo
journey_start_monitor
journey_wait_until "$ISSUE" 15 'backlog offers task' journey_backlog_offers "$ISSUE"
journey_command 'select 1'
journey_wait_until "$ISSUE" 65 'task merged after a coder retry' journey_pr_merged
journey_wait_until "$ISSUE" 12 'task reaped' journey_task_reaped "$ISSUE"
journey_assert 'attributed to the actual CLI model' journey_mill_logged "agent stopped incomplete (agent-idle-after-launch) - routing to stage-failure-coding with executed-model=$(cat "$FAKE_ROOT/first-coder")"
journey_assert 'one relaunch' test "$(journey_agent_launch_count "$ISSUE" coding)" = 2
journey_assert 'no operator recovery' test "$(journey_approval_count)" = 1
journey_assert_landed "$ISSUE"
journey_finish
