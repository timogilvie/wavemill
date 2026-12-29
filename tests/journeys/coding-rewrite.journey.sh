#!/usr/bin/env bash
# HOK-3748. Both variants exercise the real relocation, Stop hook and launch prompt.
set -euo pipefail
source "$(dirname "$0")/harness.sh"
reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then echo "SKIP coding-rewrite journey: $reason"; exit 0; fi
ISSUE=JRN-1
export FAKE_AGENT_SCRIPT_DIR="$JOURNEY_HARNESS_DIR/fixtures/coding-rewrite/fake-agent"
export WAVEMILL_CODING_OWNER_GRACE_SECONDS=0 WAVEMILL_STAGE_FAILURE_MAX_ATTEMPTS=2
journey_init "coding-rewrite${1:-}"
if [[ "${1:-}" == -exhausted ]]; then
  JOURNEY_EXPECT_ATTENTION=1
  touch "$FAKE_ROOT/never-fix"
fi
journey_set_approval_budget 1
journey_set_tick_budget 120
fakes_linear_add_issue "$ISSUE" 'Add journey output file' Todo
journey_start_monitor
journey_wait_until "$ISSUE" 25 'backlog offers task' journey_backlog_offers "$ISSUE"
journey_command 'select 1'
if [[ -f "$FAKE_ROOT/never-fix" ]]; then
  exhausted() {
    local dir
    dir="$(journey_feature_dir "$ISSUE" 2>/dev/null)" || return 1
    jq -e '.detail.escalationBasis == "exhausted:stage-failure-coding"' "$dir/.needs-attention" >/dev/null 2>&1
  }
  journey_wait_until "$ISSUE" 65 'bounded exhaustion' exhausted
  projected() {
    jq -e --arg id "$ISSUE" '[.items[] | select(.taskId == $id and any(.evidence[]?; .source == ".needs-attention"))] | length == 1' "$STATE_DIR/attention.json" >/dev/null 2>&1
  }
  journey_wait_until "$ISSUE" 8 'one attention item' projected
  journey_assert 'exhaustion remains visible' exhausted
  journey_assert 'no review' test "$(journey_agent_launch_count "$ISSUE" review)" = 0
else
  journey_wait_until "$ISSUE" 65 'third coder launched' test -f "$FAKE_ROOT/prompt-3"
  journey_wait_until "$ISSUE" 40 'task merged' journey_pr_merged
  journey_wait_until "$ISSUE" 12 'task reaped' journey_task_reaped "$ISSUE"
  journey_assert_landed "$ISSUE"
fi
journey_assert 'relocated empty marker' journey_mill_logged 'Recovered misplaced .coding-complete from .coding-complete'
journey_assert 'invalid completion attributed to the executing model' journey_mill_logged "routing to stage-failure-coding with executed-model=$(cat "$FAKE_ROOT/first-coder")"
journey_assert 'exactly two retries' test "$(journey_agent_launch_count "$ISSUE" coding)" = 3
journey_assert 'rewrite delivered' grep -qF 'Rewrite .coding-complete' "$FAKE_ROOT/prompt-2"
journey_assert 'relocated marker validation details delivered' \
  grep -qF 'MALFORMED_JSON at $: .coding-complete must contain valid JSON.' "$FAKE_ROOT/prompt-2"
journey_assert 'second error delivered' grep -qF 'INVALID_FIELD_TYPE at $.notes' "$FAKE_ROOT/prompt-3"
journey_assert 'only the plan approval' test "$(journey_approval_count)" = 1
journey_assert_no_unhandled_fake_calls
journey_finish
