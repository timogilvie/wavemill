#!/usr/bin/env bash
# Golden journey (HOK-3517): a live Codex retirement chooser is a harness
# failure, not a parked running stage or an input the mill may answer.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP codex-model-retirement-prompt journey: $reason"
  exit 0
fi

ISSUE="JRN-3517"
FIXTURE_DIR="$(cd "$(dirname "$0")/fixtures/codex-model-retirement" && pwd)"
export WAVEMILL_PLANNER_MODEL="claude-sonnet-5"
export WAVEMILL_CODER_MODEL="gpt-6.1-terra"
export WAVEMILL_REVIEWER_MODEL="gpt-6.1-terra"
export FAKE_CODEX_RETIREMENT_STAGES="coding review"
export FAKE_AGENT_SCRIPT_DIR="$(cd "$(dirname "$0")/fixtures/codex-model-retirement/fake-agent" && pwd)"
journey_init codex-model-retirement-prompt
CODEX_CONFIG="$HOME/.codex/config.toml"
mkdir -p "$(dirname "$CODEX_CONFIG")"
printf '[notice.model_migrations]\n' > "$CODEX_CONFIG"
CODEX_CONFIG_CHECKSUM="$(cksum "$CODEX_CONFIG")"
journey_set_tick_budget 80
export FAKE_HOKUSAI_SCRIPT="$FIXTURE_DIR/hokusai-script.json"
export FAKE_HOKUSAI_LOG="$JOURNEY_TMP/logs/hokusai.jsonl"
: > "$FAKE_HOKUSAI_LOG"
journey_write_config '{"router":{"enabled":true,"hokusai":{"endpoint":"https://hokusai.fake/api/v1/models/30/predict","apiKey":"journey-token","timeout":5000}}}'
printf 'ROUTER_ENABLED=true\nAGENT_CMD_EXPLICIT=false\n' >> "$MONITOR_ENV"
fakes_linear_add_issue "$ISSUE" "Recover a Codex retirement chooser without input" Todo
journey_start_monitor
journey_wait_until "$ISSUE" 5 "backlog offers task" journey_backlog_offers "$ISSUE"
journey_command "select 1"

phase_is() { [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
journey_wait_until "$ISSUE" 5 "planning launched" phase_is planning
journey_wait_until "$ISSUE" 8 "Codex coding launched" phase_is coding
FEATURE_DIR="$(journey_feature_dir "$ISSUE")"
retry_recorded() {
  jq -e '.failureKind == "codex-model-retirement" and .class == "retryable"' \
    "$FEATURE_DIR/.coding-failure-decision.json" >/dev/null 2>&1
}
journey_wait_until "$ISSUE" 15 "retirement chooser becomes a retryable harness failure" retry_recorded
coding_relaunched() { [[ "$(journey_agent_launch_count "$ISSUE" coding)" -ge 2 ]]; }
journey_wait_until "$ISSUE" 20 "Codex coding relaunches after bounded retry" coding_relaunched
journey_wait_until "$ISSUE" 12 "coding completes after Hokusai replacement route" phase_is review
review_retry_recorded() {
  jq -e '.failureKind == "codex-model-retirement" and .class == "retryable"' \
    "$FEATURE_DIR/.review-failure-decision.json" >/dev/null 2>&1
}
journey_wait_until "$ISSUE" 15 "Codex review chooser becomes a retryable harness failure" review_retry_recorded
review_relaunched() { [[ "$(journey_agent_launch_count "$ISSUE" review)" -ge 2 ]]; }
journey_wait_until "$ISSUE" 20 "Codex review relaunches after Hokusai replacement route" review_relaunched
journey_wait_until "$ISSUE" 15 "PR merged" journey_pr_merged

journey_assert "the chooser consumed exactly one bounded retry" test "$(journey_agent_launch_count "$ISSUE" coding)" = "2"
journey_assert "the review chooser consumed exactly one bounded retry" test "$(journey_agent_launch_count "$ISSUE" review)" = "2"
journey_assert "the chooser received no selection input" test ! -s "$FAKE_ROOT/logs/codex-retirement-input"
journey_assert "Hokusai was re-asked without the retired runtime route" \
  journey_jq_true -s 'map(select(.inferenceLogId == "retirement-reask" and (.availableCoderModels | index("gpt-6.1-terra") | not))) | length >= 1' "$FAKE_HOKUSAI_LOG"
journey_assert "the persisted coding route records the Hokusai replacement" \
  jq -e '.coding.model == "claude-sonnet-5"' "$FEATURE_DIR/.phase-config.json" >/dev/null
journey_assert "the persisted reviewer route records the Hokusai replacement" \
  jq -e '.review.model == "claude-sonnet-5"' "$FEATURE_DIR/.phase-config.json" >/dev/null
journey_assert "the temporary Codex config is untouched" \
  bash -c 'test "$(cksum "$1")" = "$2"' _ "$CODEX_CONFIG" "$CODEX_CONFIG_CHECKSUM"
journey_wait_until "$ISSUE" 8 "task reaped" journey_task_reaped "$ISSUE"
journey_assert_landed "$ISSUE"
journey_finish
