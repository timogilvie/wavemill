#!/usr/bin/env bash
# Golden journey (HOK-3517): planning is a live Codex stage too.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then echo "SKIP codex planner retirement journey: $reason"; exit 0; fi

ISSUE="JRN-3517"
FIXTURE_DIR="$(cd "$(dirname "$0")/fixtures/codex-model-retirement" && pwd)"
# Hokusai's first answer is the retired planner. Pinning it here would be an
# operator override, which routing re-applies over any replacement.
export WAVEMILL_CODER_MODEL="claude-sonnet-5"
export WAVEMILL_REVIEWER_MODEL="claude-sonnet-5"
export FAKE_CODEX_RETIREMENT_STAGES="planning"
export FAKE_AGENT_SCRIPT_DIR="$FIXTURE_DIR/fake-agent"
journey_init codex-model-retirement-planner-prompt
CODEX_CONFIG="$HOME/.codex/config.toml"; mkdir -p "$(dirname "$CODEX_CONFIG")"; printf '[notice.model_migrations]\n' > "$CODEX_CONFIG"; CODEX_CONFIG_CHECKSUM="$(cksum "$CODEX_CONFIG")"
export FAKE_HOKUSAI_SCRIPT="$FIXTURE_DIR/hokusai-planner-script.json"
export FAKE_HOKUSAI_LOG="$JOURNEY_TMP/logs/hokusai.jsonl"; : > "$FAKE_HOKUSAI_LOG"
journey_write_config '{"router":{"enabled":true,"hokusai":{"endpoint":"https://hokusai.fake/api/v1/models/30/predict","apiKey":"journey-token","timeout":5000}}}'
printf 'ROUTER_ENABLED=true\nAGENT_CMD_EXPLICIT=false\n' >> "$MONITOR_ENV"
fakes_linear_add_issue "$ISSUE" "Recover a planner retirement chooser without input" Todo
journey_set_tick_budget 80; journey_start_monitor
journey_wait_until "$ISSUE" 5 "backlog offers task" journey_backlog_offers "$ISSUE"; journey_command "select 1"
phase_is() { [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
planner_retry_recorded() { jq -e '.failureKind == "codex-model-retirement" and .class == "retryable"' "$FEATURE_DIR/.planning-failure-decision.json" >/dev/null 2>&1; }
journey_wait_until "$ISSUE" 8 "planning launched" phase_is planning
FEATURE_DIR="$(journey_feature_dir "$ISSUE")"
journey_wait_until "$ISSUE" 15 "planner chooser is a retryable harness failure" planner_retry_recorded
planner_relaunched() { [[ "$(journey_agent_launch_count "$ISSUE" planning)" -ge 2 ]]; }
journey_wait_until "$ISSUE" 20 "planner relaunches after Hokusai route replacement" planner_relaunched
journey_wait_until "$ISSUE" 15 "coding starts after replacement planner" phase_is coding
PLANNER_MODELS="$(jq -sr '[.[] | select(.type == "launch" and .kind == "planning") | .model] | .[0:2][]' "$FEATURE_DIR/.session-ownership.jsonl" | tr '\n' ' ')"
journey_wait_until "$ISSUE" 20 "PR merged" journey_pr_merged
journey_assert "the planner relaunched on Hokusai's replacement" test "$PLANNER_MODELS" = "gpt-6.1-terra claude-sonnet-5 "
journey_assert "planner chooser consumed one bounded retry" \
  test "$(grep -c 'planning failed (codex-model-retirement, retryable), relaunch 1/3 via routing' "$JOURNEY_TMP/logs/status.log" || true)" = "1"
journey_assert "planner chooser received no selection input" test ! -s "$FAKE_ROOT/logs/codex-retirement-input"
journey_assert "Hokusai re-asked without retired planner route" journey_jq_true -s 'map(select(.inferenceLogId == "retirement-planner-reask" and (.availablePlannerModels | index("gpt-6.1-terra") | not))) | length >= 1' "$FAKE_HOKUSAI_LOG"
journey_assert "Codex config remains untouched" bash -c 'test "$(cksum "$1")" = "$2"' _ "$CODEX_CONFIG" "$CODEX_CONFIG_CHECKSUM"
journey_wait_until "$ISSUE" 8 "task reaped" journey_task_reaped "$ISSUE"; journey_assert_landed "$ISSUE"; journey_finish
