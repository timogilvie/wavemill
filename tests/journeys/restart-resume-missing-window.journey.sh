#!/usr/bin/env bash
# A coder lost with the old tmux session is recovered promptly after restart.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP restart-resume-missing-window journey: $reason"
  exit 0
fi

ISSUE="JRN-1"
export FAKE_AGENT_SCRIPT_DIR="$(cd "$(dirname "$0")/fixtures/restart-resume-missing-window/fake-agent" && pwd)"
journey_init restart-resume-missing-window
fakes_linear_add_issue "$ISSUE" "Restart recovers a missing coder window" Todo
export WAVEMILL_CODING_OWNER_GRACE_SECONDS=0
journey_start_monitor
journey_set_tick_budget 100
journey_wait_until "$ISSUE" 5 "backlog offers $ISSUE" journey_backlog_offers "$ISSUE"
journey_command "select 1"
phase_is() { [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
first_coding_launch_recorded() { [[ "$(journey_agent_launch_count "$ISSUE" coding)" -eq 1 ]]; }
journey_wait_until "$ISSUE" 8 "coder launched before restart" phase_is coding
journey_wait_until "$ISSUE" 40 "first coding launch recorded" first_coding_launch_recorded

before="$(journey_tick)"
journey_stop_monitor
# The monitor never acknowledges a "quit" line's offset (it relies on the
# process exiting instead), so the restarted monitor below would otherwise
# replay this same stale "quit" from the recreated command file and exit
# immediately.
rm -f "/tmp/wavemill-${SESSION}-commands" 2>/dev/null || true
tmux kill-session -t "=$SESSION"  # allow-world-lifetime: journey models a missing-window recovery by removing the mill session itself; the world host (tmux server) stays alive
fakes_start_world_host "$SESSION" "$REPO_DIR" mill
journey_start_monitor
recovered() { [[ "$(journey_agent_launch_count "$ISSUE" coding)" -ge 2 ]]; }
# The recovery controller confirms "window missing" on two passes before it
# acts (HOK-3512), then relaunches on a later pass, so this takes a handful
# of monitor passes, not one or two.
journey_wait_until "$ISSUE" 20 "missing coder window recovered after restart" recovered

after="$(journey_tick)"
journey_assert "recovery happened within a bounded number of passes" test "$((after - before))" -le 20
journey_wait_until "$ISSUE" 12 "resumed coder reaches review" phase_is review
journey_assert "exactly two coding launches" test "$(journey_agent_launch_count "$ISSUE" coding)" = 2
journey_assert_no_unhandled_fake_calls
journey_finish
