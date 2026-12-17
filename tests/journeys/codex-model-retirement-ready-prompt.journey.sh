#!/usr/bin/env bash
# Golden journey (HOK-3517): a Ready remediation agent parked at a live Codex
# retirement chooser is ended without input, and Ready relaunches on Hokusai's
# replacement. ready-fail-remediate covers the remediation chain itself.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP codex-model-retirement-ready-prompt journey: $reason"
  exit 0
fi

ISSUE="JRN-3517"
FIXTURE_DIR="$(cd "$(dirname "$0")/fixtures/codex-model-retirement" && pwd)"
export WAVEMILL_CODER_MODEL="gpt-6.1-terra"
export FAKE_CODEX_RETIREMENT_STAGES="ready"
export FAKE_AGENT_SCRIPT_DIR="$FIXTURE_DIR/fake-agent"
export READY_REMEDIATION_SCRIPT="$FIXTURE_DIR/../ready-fail-remediate/fake-agent/coding"
journey_init codex-model-retirement-ready-prompt
export FAKE_HOKUSAI_SCRIPT="$FIXTURE_DIR/hokusai-script.json"
export FAKE_HOKUSAI_LOG="$JOURNEY_TMP/logs/hokusai.jsonl"
: > "$FAKE_HOKUSAI_LOG"
journey_write_config '{"router":{"enabled":true,"hokusai":{"endpoint":"https://hokusai.fake/api/v1/models/30/predict","apiKey":"journey-token","timeout":5000}}}'
fakes_linear_add_issue "$ISSUE" "Recover a Ready retirement chooser" Todo

# CI is red until the remediation's fix reaches the PR branch.
ci_set_pr1() {
  fakes_gh_state_lock
  fakes_gh_state '.checks.byPr["1"] = [{name: "unit-tests", conclusion: $c}]' --arg c "$1"
  fakes_gh_state_unlock
}
ci_set_pr1 FAILURE
fix_pushed() {
  local head
  head="$(jq -r '.prs["1"].headRefName // empty' "$FAKE_GH_STATE")"
  git --git-dir "$FAKE_GH_ORIGIN" show "refs/heads/$head:journey-output.txt" 2>/dev/null | grep -q '^fixed: ' || return 1
  ci_set_pr1 SUCCESS
}

phase_is() { [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
retry_recorded() {
  jq -e '.failureKind == "codex-model-retirement" and .class == "retryable"' \
    "$(journey_feature_dir "$ISSUE")/.ready-failure-decision.json" >/dev/null 2>&1
}

journey_start_monitor
journey_set_tick_budget 85
journey_wait_until "$ISSUE" 5 "backlog offers task" journey_backlog_offers "$ISSUE"
journey_command "select 1"
journey_wait_until "$ISSUE" 5 "planning launched" phase_is planning
journey_wait_until "$ISSUE" 8 "coding launched" phase_is coding
journey_wait_until "$ISSUE" 8 "review launched" phase_is review
journey_wait_until "$ISSUE" 20 "Ready remediation chooser becomes a retryable harness failure" retry_recorded
journey_wait_until "$ISSUE" 20 "the replacement remediation pushed a green head" fix_pushed
OWNED_MODELS="$(jq -r 'select(.type == "launch" and .kind == "ready-remediation") | .model' \
  "$(journey_feature_dir "$ISSUE")/.session-ownership.jsonl" | tr '\n' ' ')"
journey_wait_until "$ISSUE" 15 "PR merged" journey_pr_merged
journey_wait_until "$ISSUE" 8 "task reaped" journey_task_reaped "$ISSUE"

journey_assert "Ready remediation launched twice: the retired model, then Hokusai's replacement" \
  test "$OWNED_MODELS" = "gpt-6.1-terra claude-sonnet-5 "
journey_assert "Ready charged the chooser to its own bounded budget" \
  grep -q 'Ready failed (codex-model-retirement, retryable), re-running Ready checks (attempt 1/' "$JOURNEY_TMP/logs/status.log"
journey_assert "the chooser received no selection input" test ! -s "$FAKE_ROOT/logs/codex-retirement-input"
journey_assert "Hokusai was re-asked without the retired runtime route" \
  journey_jq_true -s 'map(select(.inferenceLogId == "retirement-reask" and (.availableCoderModels | index("gpt-6.1-terra") | not))) | length >= 1' "$FAKE_HOKUSAI_LOG"
journey_assert_landed "$ISSUE"
journey_finish
