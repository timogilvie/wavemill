#!/usr/bin/env bash
# HOK-3548: a polluted parent/.env cannot change a normal Claude launch's
# subscription auth. A recorded credit failure pages once without a stage
# retry; a newer valid completion then advances through review and merge.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP claude-auth-environment-recovery journey: $reason"
  exit 0
fi

ISSUE="JRN-3548"
export FAKE_AGENT_SCRIPT_DIR="$(cd "$(dirname "$0")/fixtures/happy-path/fake-agent" && pwd)"
export FAKE_AGENT_CAPTURE_AUTH=1
export FAKE_AGENT_CLAUDE_CREDIT_FAILURE_ONCE=1
export ANTHROPIC_API_KEY=dummy-parent-credential
export ANTHROPIC_AUTH_TOKEN=dummy-parent-token
journey_init claude-auth-environment-recovery
JOURNEY_EXPECT_ATTENTION=1
printf 'ANTHROPIC_API_KEY=dummy-dotenv-credential\n' > "$REPO_DIR/.env"
fakes_linear_add_issue "$ISSUE" "Keep Claude subscription auth across stage recovery" Todo
journey_start_monitor
journey_set_tick_budget 70
journey_wait_until "$ISSUE" 5 "backlog offers task" journey_backlog_offers "$ISSUE"
journey_command "select 1"

phase_is() { [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
journey_wait_until "$ISSUE" 5 "planning launched" phase_is planning
journey_wait_until "$ISSUE" 8 "coding launched" phase_is coding
FEATURE_DIR="$(journey_feature_dir "$ISSUE")"
attention_present() {
  jq -e '.detail.escalationBasis == "policy-terminal:terminal"' \
    "$FEATURE_DIR/.needs-attention" >/dev/null 2>&1
}
journey_wait_until "$ISSUE" 12 "auth failure escalated" attention_present

journey_assert "one coding launch before recovery" test "$(journey_agent_launch_count "$ISSUE" coding)" = "1"
journey_assert "no coding failure retry was charged" test ! -e "$FEATURE_DIR/.retry-stage-failure-coding-count"
journey_assert "the failure is an auth environment fault" \
  jq -e '.failureKind == "claude-auth-environment-error" and .class == "terminal"' \
    "$FEATURE_DIR/.coding-failure-decision.json"
journey_assert "normal Claude launches saw no Anthropic credential" \
  jq -e -s 'length >= 2 and all(.[]; .keyPresent == false and .tokenPresent == false)' \
    "$FAKE_ROOT/logs/auth-observed.jsonl"
journey_assert "owned Claude launches record subscription auth" \
  jq -e -s 'length >= 2 and all(.[]; .authSource == "subscription")' \
    "$FEATURE_DIR/.session-ownership.jsonl"

# A resumed coder committed work and wrote its marker after the failed result.
# The monitor must consume the new evidence without an operator stage-result edit.
WT_DIR="${FEATURE_DIR%/features/*}"
printf 'implemented %s\n' "$ISSUE" > "$WT_DIR/journey-output.txt"
git -C "$WT_DIR" add journey-output.txt
git -C "$WT_DIR" -c user.name=fake-agent -c user.email=fake-agent@example.invalid commit -q -m "$ISSUE: implement"
sleep 1
jq -n --arg commit "$(git -C "$WT_DIR" rev-parse HEAD)" \
  '{stage:"coding",confidence:"high",commit:$commit}' > "$FEATURE_DIR/.coding-complete"

journey_wait_until "$ISSUE" 10 "fresh completion advanced to review" phase_is review
journey_wait_until "$ISSUE" 15 "PR merged" journey_pr_merged
journey_wait_until "$ISSUE" 8 "task reaped" journey_task_reaped "$ISSUE"
journey_assert_landed "$ISSUE"
journey_assert "one escalation was observed" test "$JOURNEY_SAW_ATTENTION" = "1"
journey_finish
