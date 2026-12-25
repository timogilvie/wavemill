#!/usr/bin/env bash
# Golden journey (HOK-3772): one queued human prompt on a busy Claude task
# counts once, while the separate headless probe prompt counts zero.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP typed-message-headless-and-queued journey: $reason"
  exit 0
fi

ISSUE="JRN-3772"
export FAKE_AGENT_SCRIPT_DIR="$(cd "$(dirname "$0")/fixtures/typed-message-headless-and-queued/fake-agent" && pwd -P)"
journey_init typed-message-headless-and-queued
export JOURNEY_TMP
printf '{"verdict":"ready","codeReviewFindings":[]}\n' > "$JOURNEY_TMP/review-verdict.json"
export FAKE_JUDGE_VERDICT_FILE="$JOURNEY_TMP/review-verdict.json"
journey_write_monitor_env
journey_set_tick_budget 60
fakes_linear_add_issue "$ISSUE" "Count one queued human message and ignore headless probe" Todo
journey_start_monitor
journey_wait_until "$ISSUE" 5 "backlog offers task" journey_backlog_offers "$ISSUE"
journey_command "select 1"
phase_is() { [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
journey_wait_until "$ISSUE" 5 "planning launched" phase_is planning
journey_wait_until "$ISSUE" 8 "Claude coding launched" phase_is coding
journey_wait_until "$ISSUE" 8 "review launched" phase_is review
journey_wait_until "$ISSUE" 15 "PR merged" journey_pr_merged
journey_wait_until "$ISSUE" 8 "task reaped" journey_task_reaped "$ISSUE"

journey_assert "queued human message and headless probe score exactly one human touch" \
  npx tsx "$(dirname "$0")/lib/typed-message-headless-and-queued.ts"
journey_assert_landed "$ISSUE"
journey_finish
