#!/usr/bin/env bash
# wavemill-test-suite: none
# Disabled in CI until HOK-3774 lands: the monitor ignores TERM when the fake
# agent exits, so this journey hangs the shard. Re-enable by removing the
# marker above once HOK-3774 (hotfix PR #1999) is merged.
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
kill -TERM "$JOURNEY_MONITOR_PID"
wait "$JOURNEY_MONITOR_PID" 2>/dev/null || true
tmux kill-session -t "=$SESSION"  # allow-world-lifetime: journey models a missing-window recovery by removing the mill session itself; the world host (tmux server) stays alive
fakes_start_world_host "$SESSION" "$REPO_DIR" mill
journey_start_monitor
recovered() { [[ "$(journey_agent_launch_count "$ISSUE" coding)" -ge 2 ]]; }
journey_wait_until "$ISSUE" 2 "missing coder window recovered within two monitor passes" recovered

after="$(journey_tick)"
journey_assert "recovery took at most two passes" test "$((after - before))" -le 2
journey_wait_until "$ISSUE" 12 "resumed coder reaches review" phase_is review
journey_assert "exactly two coding launches" test "$(journey_agent_launch_count "$ISSUE" coding)" = 2
journey_assert_no_unhandled_fake_calls
journey_finish
