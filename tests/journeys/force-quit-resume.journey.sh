#!/usr/bin/env bash
# Golden journey for HOK-3747 (REQ-F9): a force quit while a stage agent is
# in flight tears it down through stage_agent_teardown with a
# controller-termination exit fact, instead of the raw `tmux kill-session`
# that caused the 2026-12-18 14:37 incident (HOK-3442 coding, HOK-3688
# review both misclassified `native-unclassified` on resume and spent a
# relaunch). After restart, the mill replays the torn-down stage directly
# through the recovery-contract path with zero operator touches and no
# retry charged — exercised once for coding, once for review, on the same
# task as it moves through both stages.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP force-quit-resume journey: $reason"
  exit 0
fi

ISSUE="JRN-1"
export FAKE_AGENT_SCRIPT_DIR
FAKE_AGENT_SCRIPT_DIR="$(cd "$(dirname "$0")/fixtures/force-quit-resume/fake-agent" && pwd)"
journey_init force-quit-resume
fakes_linear_add_issue "$ISSUE" "Force quit mid-stage, then resume" Todo

# fakes_setup (journey_init) unsets TMUX so production code's tmux *calls*
# never target the sandbox's own server (tests/fakes/bin/tmux already pins
# every call to the private FAKE_TMUX_SOCK regardless of $TMUX). But
# quit_and_kill_session reads $TMUX itself as a decision ("am I running
# inside tmux, so should I tear down stages and kill the session on quit?"),
# so it needs a non-empty placeholder here, as a real mill's control pane
# always has one. The wrapper ignores this value for connectivity.
export TMUX="/tmp/journey-fake.tmux,0,0"

journey_start_monitor
journey_set_tick_budget 90
journey_wait_until "$ISSUE" 5 "backlog offers $ISSUE" journey_backlog_offers "$ISSUE"
journey_command "select 1"

# The real force-quit is two 'q' keypresses: the first asks the mill to quit
# once active tasks finish ("Will quit after N active task(s) finish. Press q
# again to force quit."); the second, while a task is still active, forces
# quit_and_kill_session immediately. One journey_command per keypress, with a
# wait for the first message between them so they land on separate ticks.
journey_force_quit() {
  local before after i
  before="$(journey_mill_log_count "Press q again to force quit")"
  before="${before:-0}"
  journey_command "quit"
  for i in $(seq 1 40); do
    after="$(journey_mill_log_count "Press q again to force quit")"
    after="${after:-0}"
    [[ "$after" -gt "$before" ]] && break
    sleep 0.25
  done
  journey_command "quit"
  for i in $(seq 1 40); do
    kill -0 "$JOURNEY_MONITOR_PID" 2>/dev/null || break
    sleep 0.25
  done
  # An operator quit ends the supervisor too. A supervisor that outlives it
  # restarts the monitor beside the one the resume below starts, and the two
  # race each other's launches.
  if kill -0 "$JOURNEY_MONITOR_PID" 2>/dev/null; then
    SUPERVISOR_SURVIVED_QUIT=1
  fi
  JOURNEY_MONITOR_PID=""
}
SUPERVISOR_SURVIVED_QUIT=0

phase_is() { [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
coding_launch_count() { journey_agent_launch_count "$ISSUE" coding; }
review_launch_count() { journey_agent_launch_count "$ISSUE" review; }
retry_count_zero() {
  local file="$FEATURE_DIR/.retry-stage-failure-$1-count"
  [[ ! -f "$file" ]] || [[ "$(cat "$file" 2>/dev/null || echo 0)" == "0" ]]
}
no_native_unclassified() {
  journey_mill_not_logged "native-unclassified"
}

journey_wait_until "$ISSUE" 8  "task launched into planning" phase_is planning
FEATURE_DIR="$(journey_feature_dir "$ISSUE")"
journey_wait_until "$ISSUE" 15 "coder reaches coding, in flight" phase_is coding
coder_launched_once() { [[ "$(coding_launch_count)" -eq 1 ]]; }
journey_wait_until "$ISSUE" 10 "first coding launch recorded" coder_launched_once
coder_sleeping() { [[ -f "$FEATURE_DIR/.journey-first-coding" && ! -f "$FEATURE_DIR/.coding-complete" ]]; }
journey_wait_until "$ISSUE" 10 "coder is in flight (no .coding-complete yet)" coder_sleeping

# ── Force quit #1: coding in flight ─────────────────────────────────────────
journey_log "force-quitting the mill with coding in flight"
journey_force_quit
journey_assert "session is gone after force quit #1" journey_session_gone
# The monitor never acknowledges a "quit" line's offset (it relies on the
# process exiting instead), so the restarted monitor below would otherwise
# replay this same stale "quit" from the recreated command file and exit
# immediately (HOK-3774 gotcha).
rm -f "/tmp/wavemill-${SESSION}-commands" 2>/dev/null || true
# Resume mirrors a fresh `wavemill mill` start: recreate the session so the
# monitor's stage recovery can replay agents into windows.
fakes_start_world_host "$SESSION" "$REPO_DIR" mill
journey_start_monitor

coding_replayed() { [[ "$(coding_launch_count)" -eq 2 ]]; }
journey_wait_until "$ISSUE" 20 "coding replayed after resume (no window-missing recovery branch)" coding_replayed
journey_wait_until "$ISSUE" 12 "replayed coder reaches review, in flight" phase_is review
reviewer_launched_once() { [[ "$(review_launch_count)" -eq 1 ]]; }
journey_wait_until "$ISSUE" 10 "first review launch recorded" reviewer_launched_once
reviewer_sleeping() { [[ -f "$FEATURE_DIR/.journey-first-review" ]] && [[ "$(jq -r '.status // empty' "$FEATURE_DIR/.review-result.json" 2>/dev/null)" != "ready" ]]; }
journey_wait_until "$ISSUE" 10 "reviewer is in flight (no verdict yet)" reviewer_sleeping

echo ""
echo "After the first quit/resume (coding):"
journey_assert "coding's retry-stage-failure counter was never charged" retry_count_zero coding
journey_assert "no decision was recorded native-unclassified" no_native_unclassified

# ── Force quit #2: review in flight ─────────────────────────────────────────
journey_log "force-quitting the mill a second time with review in flight"
journey_force_quit
journey_assert "session is gone after force quit #2" journey_session_gone
rm -f "/tmp/wavemill-${SESSION}-commands" 2>/dev/null || true
# Recreate the session before resume (mirrors a fresh `wavemill mill` start).
fakes_start_world_host "$SESSION" "$REPO_DIR" mill
journey_start_monitor

review_replayed() { [[ "$(review_launch_count)" -eq 2 ]]; }
journey_wait_until "$ISSUE" 20 "review replayed after the second resume" review_replayed

journey_wait_until "$ISSUE" 15 "PR merged by tend"       journey_pr_merged
journey_wait_until "$ISSUE" 8  "task reaped after merge" journey_task_reaped "$ISSUE"

echo ""
echo "After the second quit/resume (review) and landing:"
journey_assert "review's retry-stage-failure counter was never charged" retry_count_zero review
journey_assert "no decision was recorded native-unclassified" no_native_unclassified
journey_assert "a force quit ended the supervisor, so no second monitor raced the resume" test "$SUPERVISOR_SURVIVED_QUIT" = 0
journey_assert "exactly two coding launches (original + replay, no extra retry)" test "$(coding_launch_count)" = 2
journey_assert "exactly two review launches (original + replay, no extra retry)" test "$(review_launch_count)" = 2
journey_assert_landed "$ISSUE"

journey_finish
