#!/usr/bin/env bash
# Golden journey: an operator reroute issued while a task is in the planning
# phase is the model that launches for coding (HOK-3811).
#
# Protects against: the three loss points fixed in HOK-3811 —
#   1. route-tasks.ts overwriting .post-expansion-route.json without carrying
#      forward overrides already written by reroute-task.ts;
#   2. apply_expanded_route_if_present reading top-level .coder (Hokusai's
#      recommendation) instead of stageRoutes.coder.executed;
#   3. the sealed-single freeze replacing operator overrides with the sealed
#      intent's value.
#
# The journey proves the happy path: Hokusai recommends claude-haiku-5-5, the
# operator reroutes to claude-sonnet-5-5 while the task is still in planning,
# and coding launches on claude-sonnet-5-5. Zero operator touches in the eval.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP reroute-during-planning journey: $reason"
  exit 0
fi

FIXTURE_DIR="$(cd "$(dirname "$0")/fixtures/reroute-during-planning" && pwd)"
ISSUE="JRN-1"
unset WAVEMILL_PHASE WAVEMILL_ISSUE
journey_init reroute-during-planning
fakes_linear_add_issue "$ISSUE" "Add journey output file" Todo

# Hokusai recommends claude-haiku-5-5; the operator reroute overrides to
# claude-sonnet-5-5. Routing must be enabled and the agent command must be
# unpinned so the model choice matters.
export FAKE_HOKUSAI_SCRIPT="$FIXTURE_DIR/hokusai-script.json"
export FAKE_HOKUSAI_LOG="$JOURNEY_TMP/logs/hokusai.jsonl"
: > "$FAKE_HOKUSAI_LOG"

journey_write_config '{
  "router": {
    "enabled": true,
    "hokusai": {"endpoint": "https://hokusai.fake/api/v1/models/30/predict", "apiKey": "journey-token", "timeout": 5000}
  }
}'
{
  printf 'ROUTER_ENABLED=true\n'
  printf 'AGENT_CMD_EXPLICIT=false\n'
} >> "$MONITOR_ENV"

journey_start_monitor
journey_set_tick_budget 90
journey_wait_until "$ISSUE" 5  "backlog offers $ISSUE" journey_backlog_offers "$ISSUE"
journey_command "select 1"

phase_is() { [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
FEATURE_DIR=""
remember_feature_dir() { FEATURE_DIR="$(journey_feature_dir "$ISSUE" 2>/dev/null || true)"; [[ -n "$FEATURE_DIR" ]]; }

journey_wait_until "$ISSUE" 5  "task launched into planning" phase_is planning
journey_wait_until "$ISSUE" 5  "feature dir known"           remember_feature_dir

# The operator's one touch: reroute the coder while the task is still in
# planning — before the route job has produced .post-expansion-route.json.
journey_log "operator: reroute $ISSUE coder to claude-sonnet-5-5 (during planning)"
npx tsx "$JOURNEY_INSTALL_DIR/tools/reroute-task.ts" "$ISSUE" --phase coding \
  --model claude-sonnet-5-5 \
  --feature-dir "$FEATURE_DIR" --repo "$REPO_DIR" \
  > "$JOURNEY_TMP/logs/reroute.json" \
  || journey_fail "reroute-task failed: $(cat "$JOURNEY_TMP/logs/reroute.json")"

journey_wait_until "$ISSUE" 8  "coding launched"  phase_is coding

# Capture the expanded route record while the feature dir is still present.
# (After reap the feature dir is gone; the archived session-ownership carries
# the launched model, but not the full stageRoutes overrides.)
CAPTURED_ROUTE="$JOURNEY_TMP/logs/captured-route.json"
if [[ -f "$FEATURE_DIR/.post-expansion-route.json" ]]; then
  cp "$FEATURE_DIR/.post-expansion-route.json" "$CAPTURED_ROUTE"
elif [[ -f "$FEATURE_DIR/.initial-route.json" ]]; then
  cp "$FEATURE_DIR/.initial-route.json" "$CAPTURED_ROUTE"
else
  echo '{}' > "$CAPTURED_ROUTE"
fi

journey_wait_until "$ISSUE" 8  "review launched"  phase_is review
journey_wait_until "$ISSUE" 15 "PR merged by tend" journey_pr_merged
journey_wait_until "$ISSUE" 8  "task reaped after merge" journey_task_reaped "$ISSUE"

OWNERSHIP="$REPO_DIR/.wavemill/evals/artifacts/$ISSUE/.session-ownership.jsonl"

echo ""
echo "assertions:"
journey_assert "Hokusai was called and recommended claude-haiku-5-5" \
  journey_jq_true -s '[.[] | select(.inferenceLogId == "jrn-reroute-0001")] | length >= 1' "$FAKE_HOKUSAI_LOG"
journey_assert "coding stage launched on the rerouted model (claude-sonnet-5-5, not Hokusai's claude-haiku-5-5)" \
  journey_jq_true -s 'map(select(.type == "launch" and .kind == "coding")) | length >= 1 and all(.model == "claude-sonnet-5-5")' "$OWNERSHIP"
journey_assert "expanded route record: coder executed model is claude-sonnet-5-5 (reroute carried through expansion)" \
  journey_jq_true '.stageRoutes.coder.executed == "claude-sonnet-5-5"' "$CAPTURED_ROUTE"
journey_assert "expanded route record: one operator override on the coder" \
  journey_jq_true '[.stageRoutes.coder.overrides[] | select(.source == "operator")] | length >= 1' "$CAPTURED_ROUTE"
journey_assert "zero operator attention was requested (reroute during planning is handled silently)" \
  test "$JOURNEY_SAW_ATTENTION" = "0"
journey_assert_landed "$ISSUE"

journey_finish
