#!/usr/bin/env bash
# Golden journey (HOK-3635): a Codex coder whose session runs past four hours
# commits near its end. The mill merges and reaps the task; the commit scores
# as the agent's work, not an operator push, because the owned-session window
# ends at the rollout's last event (found through the one owned-session
# discovery), never at a launch + 4 h guess.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP codex-long-session-attribution journey: $reason"
  exit 0
fi

ISSUE="JRN-3635"
FIXTURE_DIR="$(cd "$(dirname "$0")/fixtures/codex-long-session-attribution" && pwd)"
export FAKE_AGENT_SCRIPT_DIR="$FIXTURE_DIR/fake-agent"
export FAKE_CODEX_ROLLOUT=1
journey_init codex-long-session-attribution
journey_set_tick_budget 105
export FAKE_HOKUSAI_SCRIPT="$FIXTURE_DIR/hokusai-script.json"
export FAKE_HOKUSAI_LOG="$JOURNEY_TMP/logs/hokusai.jsonl"
: > "$FAKE_HOKUSAI_LOG"
journey_write_config '{"router":{"enabled":true,"hokusai":{"endpoint":"https://hokusai.fake/api/v1/models/30/predict","apiKey":"journey-token","timeout":5000}}}'
printf 'ROUTER_ENABLED=true\nAGENT_CMD_EXPLICIT=false\n' >> "$MONITOR_ENV"
fakes_linear_add_issue "$ISSUE" "Add journey output file from a long Codex session" Todo
journey_start_monitor
journey_wait_until "$ISSUE" 5 "backlog offers task" journey_backlog_offers "$ISSUE"
journey_command "select 1"

phase_is() { [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
journey_wait_until "$ISSUE" 5  "planning launched"     phase_is planning
journey_wait_until "$ISSUE" 8  "Codex coding launched" phase_is coding
journey_wait_until "$ISSUE" 8  "review launched"       phase_is review
journey_wait_until "$ISSUE" 15 "PR merged"             journey_pr_merged
journey_wait_until "$ISSUE" 8  "task reaped"           journey_task_reaped "$ISSUE"

journey_assert "coding ran once, on the Codex harness" \
  journey_jq_true -s 'map(select(.type == "launch" and .kind == "coding" and .harness == "codex")) | length == 1' \
  "$REPO_DIR/.wavemill/evals/artifacts/$ISSUE/.session-ownership.jsonl"
journey_assert "the Codex coder committed" test -s "$FAKE_ROOT/logs/long-codex-commit"
journey_assert "the no-message task recorded a mill base merge or rebase" \
  bash -c '(( $(jq -rs "[.[] | select((.kind == \"base-merge\" or .kind == \"rebase\") and (.actor == \"mill\" or .actor == \"tend\"))] | length" "$1") >= 1 ))' _ \
  "$REPO_DIR/.wavemill/evals/artifacts/$ISSUE/.head-moves.jsonl"
journey_assert "the coder's commit 4 h after launch scores zero operator touches" \
  node --import tsx "$JOURNEY_INSTALL_DIR/tests/journeys/fixtures/codex-long-session-attribution/attribution-check.ts" \
  "$REPO_DIR" "$ISSUE" "$FAKE_GH_ORIGIN" "$(cat "$FAKE_ROOT/logs/long-codex-commit" 2>/dev/null)"
journey_assert_landed "$ISSUE"
journey_finish
