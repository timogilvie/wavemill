#!/usr/bin/env bash
# Golden journey (HOK-3745): the Claude counterpart to
# agent-not-started-prompt.journey.sh (which replays the HOK-3442 incident
# for Codex), plus the "no false gate" control the plan's acceptance
# requires. Two Claude coding launches, run one after the other so the
# second never sees the first's progress-clock skew or PR number:
#
#  1. GATE ("JRN-3746") never opens a session: the fake Claude CLI's
#     transcript write — which the real CLI (and this fake, by default)
#     performs unconditionally on invocation — is suppressed at launch via
#     FAKE_AGENT_SUPPRESS_SESSION, a knob added to tests/fakes/bin/claude for
#     this journey. That is the Claude analogue of the real incident's
#     `.session-ownership.jsonl` `pending:` row with no `resolution` row. It
#     is read as a blocking prompt (`agent-not-started`), raises one
#     operator-decision escalation and an `answer-agent` inbox item, burns
#     zero retries, and converges with no relaunch once the operator's one
#     touch lets the session open on the SAME launch.
#  2. CONTROL ("JRN-3747") is a normal launch: its session is recorded
#     immediately, the fake CLI's default behaviour. It must never report
#     `agent-not-started` and must need exactly one coding launch — the "no
#     false positive" control required alongside the gate scenario.
#
# A live Claude replica of GATE needs this file's FAKE_AGENT_SUPPRESS_SESSION
# knob specifically because the shared fake `claude` CLI
# (tests/fakes/bin/claude) otherwise always records its own session
# transcript on invocation (it must, to model `--session-id`-tagged real
# launches) before any phase script can run — unlike Codex, whose shared
# fake (tests/fakes/bin/codex) only writes a rollout when FAKE_CODEX_ROLLOUT=1
# is set, which agent-not-started-prompt.journey.sh's Codex scenario never
# sets. The knob defaults to unset/0, so every other journey's Claude
# launches keep today's unconditional write.
#
# Protects against: the incident class HOK-3745 fixes — an unknown
# pre-session gate (a prompt this mill has never seen) being read by the
# 30-minute stall clock as "stalled mid-turn", relaunching the agent into the
# very same gate and burning the stage's whole retry budget while nobody is
# told — for Claude specifically, and against the new gate firing for a
# launch that opened a session normally.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP agent-not-started-claude-prompt journey: $reason"
  exit 0
fi

GATE_ISSUE="JRN-3746"
CONTROL_ISSUE="JRN-3747"
FIXTURE_DIR="$(cd "$(dirname "$0")/fixtures/agent-not-started-claude-prompt" && pwd)"
export FAKE_AGENT_SCRIPT_DIR="$FIXTURE_DIR/fake-agent"
export WAVEMILL_CODER_MODEL="claude-opus-4-7"
journey_init agent-not-started-claude-prompt
JOURNEY_EXPECT_ATTENTION=1
export NODE_OPTIONS="--import=$FIXTURE_DIR/progress-clock.mjs $NODE_OPTIONS"
journey_set_tick_budget 110
fakes_linear_add_issue "$GATE_ISSUE" "Change whose Claude coder never opens a session" Todo

ATTENTION_FILE="$STATE_DIR/attention.json"
GATE_PROGRESS_CACHE="/tmp/wavemill-${SESSION}-${GATE_ISSUE}.progress.json"

journey_start_monitor
journey_wait_until "$GATE_ISSUE" 5 "backlog offers $GATE_ISSUE" journey_backlog_offers "$GATE_ISSUE"
journey_command "select 1"

phase_is() { [[ "$(journey_task_field "$1" phase)" == "$2" ]]; }
coding_launches() { journey_agent_launch_count "$1" coding; }
gate_reported() {
  [[ -f "$GATE_PROGRESS_CACHE" ]] || return 1
  jq -e '.blockingPrompt.id == "agent-not-started" and .blockingPrompt.agent == "generic" and .sessionOpenedAt == null' \
    "$GATE_PROGRESS_CACHE" >/dev/null 2>&1
}
answer_agent_item() {
  [[ -f "$ATTENTION_FILE" ]] || return 1
  jq -e --arg id "$GATE_ISSUE" '[.items[] | select(.kind == "answer-agent" and .taskId == $id)] | length == 1' \
    "$ATTENTION_FILE" >/dev/null 2>&1
}
escalation_logged() { [[ "$(journey_mill_log_count "$GATE_ISSUE → coding agent parked at agent-not-started, raised one operator-decision escalation")" -ge 1 ]]; }

journey_wait_until "$GATE_ISSUE" 5  "task launched into planning"                  phase_is "$GATE_ISSUE" planning
journey_wait_until "$GATE_ISSUE" 8  "Claude coding launched"                       phase_is "$GATE_ISSUE" coding
journey_wait_until "$GATE_ISSUE" 15 "no-session gate reported as agent-not-started" gate_reported
journey_wait_until "$GATE_ISSUE" 15 "one operator-decision escalation raised"       escalation_logged
journey_wait_until "$GATE_ISSUE" 10 "an answer-agent inbox item named the task"     answer_agent_item
LAUNCHES_AT_GATE="$(coding_launches "$GATE_ISSUE")"

# The operator's one touch: notice the pane and answer the (unmodelled)
# dialog. No relaunch, no new session — the same launch's session opens.
touch "$FAKE_ROOT/claude-gate-accepted-$GATE_ISSUE"

gate_session_opened() {
  [[ -f "$GATE_PROGRESS_CACHE" ]] || return 1
  jq -e '.sessionOpenedAt != null and .blockingPrompt == null' "$GATE_PROGRESS_CACHE" >/dev/null 2>&1
}
journey_wait_until "$GATE_ISSUE" 15 "the session opens and the gate clears" gate_session_opened
journey_wait_until "$GATE_ISSUE" 12 "review launched"                      phase_is "$GATE_ISSUE" review
journey_wait_until "$GATE_ISSUE" 15 "PR merged"                            journey_pr_merged
journey_wait_until "$GATE_ISSUE" 8  "task reaped"                          journey_task_reaped "$GATE_ISSUE"

echo ""
echo "gate (JRN-3746) assertions:"
journey_assert "coding launched exactly once (zero retries spent on the gate)" \
  test "$(coding_launches "$GATE_ISSUE")" = "1"
journey_assert "no coding launch happened while the gate was open" \
  test "$LAUNCHES_AT_GATE" = "1"
journey_assert "no failed coding result was ever written" \
  test ! -f "$(journey_feature_dir "$GATE_ISSUE")/.coding-failure-decision.json"
journey_assert "exactly one stage-blocking-prompt escalation was raised" \
  test "$(journey_mill_log_count "$GATE_ISSUE → coding agent parked at agent-not-started, raised one operator-decision escalation")" = "1"
journey_assert_landed "$GATE_ISSUE"

# ── control: a seeded launch shows no gate ─────────────────────────────────
# Run only after GATE has fully reaped: the "no gate" fact has to hold with
# no progress-clock skew in effect (GATE already removed its skew file
# before reaching review) and its own PR number (fake gh's nextPr counter
# never resets, so re-using journey_pr_merged's PR-"1" assumption would
# silently check GATE's already-merged PR instead of this task's).
fakes_linear_add_issue "$CONTROL_ISSUE" "Change whose Claude coder opens a session normally" Todo
journey_wait_until "$CONTROL_ISSUE" 5 "backlog offers $CONTROL_ISSUE" journey_backlog_offers "$CONTROL_ISSUE"
journey_command "select 1"

CONTROL_PROGRESS_CACHE="/tmp/wavemill-${SESSION}-${CONTROL_ISSUE}.progress.json"
control_session_opened_no_gate() {
  [[ -f "$CONTROL_PROGRESS_CACHE" ]] || return 1
  jq -e '.sessionOpenedAt != null and .blockingPrompt == null' "$CONTROL_PROGRESS_CACHE" >/dev/null 2>&1
}
control_pr_number() { journey_task_field "$CONTROL_ISSUE" pr; }
control_pr_merged() {
  local n; n="$(control_pr_number)"
  [[ -n "$n" ]] && [[ "$(fakes_gh_pr_field "$n" state)" == "MERGED" ]]
}

journey_wait_until "$CONTROL_ISSUE" 5  "$CONTROL_ISSUE launched into planning"        phase_is "$CONTROL_ISSUE" planning
journey_wait_until "$CONTROL_ISSUE" 8  "$CONTROL_ISSUE Claude coding launched"        phase_is "$CONTROL_ISSUE" coding
journey_wait_until "$CONTROL_ISSUE" 10 "$CONTROL_ISSUE's seeded session recognised, no gate" control_session_opened_no_gate
journey_wait_until "$CONTROL_ISSUE" 12 "$CONTROL_ISSUE review launched"              phase_is "$CONTROL_ISSUE" review
journey_wait_until "$CONTROL_ISSUE" 15 "$CONTROL_ISSUE PR merged"                    control_pr_merged
journey_wait_until "$CONTROL_ISSUE" 8  "$CONTROL_ISSUE task reaped"                  journey_task_reaped "$CONTROL_ISSUE"

echo ""
echo "control (JRN-3747) assertions:"
journey_assert "$CONTROL_ISSUE coding launched exactly once (no gate ever fired)" \
  test "$(coding_launches "$CONTROL_ISSUE")" = "1"
journey_assert "$CONTROL_ISSUE never raised an agent-not-started escalation" \
  test "$(journey_mill_log_count "$CONTROL_ISSUE → coding agent parked at agent-not-started")" = "0"
CONTROL_PR="$(control_pr_number)"
journey_assert "$CONTROL_ISSUE PR targeted $JOURNEY_INTEGRATION_BRANCH and merged" \
  test "$(fakes_gh_pr_field "$CONTROL_PR" baseRefName)/$(fakes_gh_pr_field "$CONTROL_PR" state)" = "$JOURNEY_INTEGRATION_BRANCH/MERGED"
journey_assert "$CONTROL_ISSUE Linear issue ended Done" \
  test "$(fakes_linear_state_of "$CONTROL_ISSUE")" = "Done"
journey_assert "$CONTROL_ISSUE task row and worktree reaped" \
  journey_task_reaped "$CONTROL_ISSUE"

journey_finish
