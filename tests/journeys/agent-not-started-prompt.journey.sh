#!/usr/bin/env bash
# Golden journey (HOK-3745): a Codex coding launch that never opens a
# session — no hook, no transcript, no rollout, exactly the 2026-12-18
# incident's `.session-ownership.jsonl` `pending:` row with no `resolution`
# row (HOK-3442) — is read as a blocking prompt (`agent-not-started`), not an
# unrecognized-pane-text stall. It raises one operator-decision escalation
# and an `answer-agent` inbox item, burns zero retries, and converges with no
# relaunch once the pending session resolves on the SAME launch.
#
# Protects against: the incident class this issue fixes — an unknown
# pre-session gate (a prompt this mill has never seen) being read by the
# 30-minute stall clock as "stalled mid-turn", relaunching the agent into the
# very same gate and burning the stage's whole retry budget while nobody is
# told.
#
# Claude's own `agent_claude_start_precondition_snippet` seam and the
# `sessionOpenedAt` fact itself are harness-agnostic (see
# shared/lib/task-progress.test.ts's `(a2)`/`(a3)` cases, which do not
# reference a harness at all, and tests/deepseek-first-run-seed.test.sh,
# which drives the real seam function). The Claude case — plus the "no
# false gate" seeded-launch control the plan's acceptance also requires —
# lives in its own file, agent-not-started-claude-prompt.journey.sh: unlike
# Codex (whose shared fake only writes a rollout when FAKE_CODEX_ROLLOUT=1,
# which this journey never sets), the shared fake `claude` CLI
# (tests/fakes/bin/claude) always records its own session transcript on
# invocation, so replaying "no session has opened yet" for Claude needed a
# small, default-off suppression knob on that shared fake
# (FAKE_AGENT_SUPPRESS_SESSION) rather than a copy of it.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP agent-not-started-prompt journey: $reason"
  exit 0
fi

ISSUE="JRN-3745"
FIXTURE_DIR="$(cd "$(dirname "$0")/fixtures/agent-not-started-prompt" && pwd)"
export FAKE_AGENT_SCRIPT_DIR="$FIXTURE_DIR/fake-agent"
export WAVEMILL_CODER_MODEL="gpt-6.1-terra"
journey_init agent-not-started-prompt
JOURNEY_EXPECT_ATTENTION=1
export NODE_OPTIONS="--import=$FIXTURE_DIR/progress-clock.mjs $NODE_OPTIONS"
journey_set_tick_budget 90
fakes_linear_add_issue "$ISSUE" "Change whose Codex coder never opens a session" Todo

ATTENTION_FILE="$STATE_DIR/attention.json"

journey_start_monitor
journey_wait_until "$ISSUE" 5 "backlog offers $ISSUE" journey_backlog_offers "$ISSUE"
journey_command "select 1"

phase_is() { [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
coding_launches() { journey_agent_launch_count "$ISSUE" coding; }
PROGRESS_CACHE="/tmp/wavemill-${SESSION}-${ISSUE}.progress.json"
gate_reported() {
  [[ -f "$PROGRESS_CACHE" ]] || return 1
  jq -e '.blockingPrompt.id == "agent-not-started" and .blockingPrompt.agent == "generic" and .sessionOpenedAt == null' \
    "$PROGRESS_CACHE" >/dev/null 2>&1
}
answer_agent_item() {
  [[ -f "$ATTENTION_FILE" ]] || return 1
  jq -e --arg id "$ISSUE" '[.items[] | select(.kind == "answer-agent" and .taskId == $id)] | length == 1' \
    "$ATTENTION_FILE" >/dev/null 2>&1
}
escalation_logged() { [[ "$(journey_mill_log_count "$ISSUE → coding agent parked at agent-not-started, raised one operator-decision escalation")" -ge 1 ]]; }

journey_wait_until "$ISSUE" 5  "task launched into planning"                      phase_is planning
journey_wait_until "$ISSUE" 8  "Codex coding launched"                            phase_is coding
journey_wait_until "$ISSUE" 15 "no-session gate reported as agent-not-started"     gate_reported
journey_wait_until "$ISSUE" 15 "one operator-decision escalation raised"           escalation_logged
journey_wait_until "$ISSUE" 10 "an answer-agent inbox item named the task"         answer_agent_item
LAUNCHES_AT_GATE="$(coding_launches)"

# The operator's one touch: notice the pane and answer the trust dialog. No
# relaunch, no new session-ownership row — the same launch's session opens.
touch "$FAKE_ROOT/codex-trust-accepted-$ISSUE"

session_opened() {
  [[ -f "$PROGRESS_CACHE" ]] || return 1
  jq -e '.sessionOpenedAt != null and .blockingPrompt == null' "$PROGRESS_CACHE" >/dev/null 2>&1
}
journey_wait_until "$ISSUE" 15 "the session opens and the gate clears"            session_opened
journey_wait_until "$ISSUE" 12 "review launched"                                  phase_is review
journey_wait_until "$ISSUE" 15 "PR merged"                                        journey_pr_merged
journey_wait_until "$ISSUE" 8  "task reaped"                                      journey_task_reaped "$ISSUE"

echo ""
echo "assertions:"
journey_assert "coding launched exactly once (zero retries spent on the gate)" \
  test "$(coding_launches)" = "1"
journey_assert "no coding launch happened while the gate was open" \
  test "$LAUNCHES_AT_GATE" = "1"
journey_assert "no failed coding result was ever written" \
  test ! -f "$(journey_feature_dir "$ISSUE")/.coding-failure-decision.json"
journey_assert "exactly one stage-blocking-prompt escalation was raised" \
  test "$(journey_mill_log_count "$ISSUE → coding agent parked at agent-not-started, raised one operator-decision escalation")" = "1"
journey_assert_landed "$ISSUE"

journey_finish
