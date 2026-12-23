#!/usr/bin/env bash
# Golden journey (HOK-3322): CI is red when Ready first checks the PR, the mill
# launches one Ready remediation, and the remediation agent reruns the flaky
# check instead of committing — the PR head never moves. The agent ends its
# turn and exits. The real monitor must see that the remediation settled at the
# launch head, re-run its own Ready check, publish the handoff, and let tend
# merge the red-then-green head with no operator touch.
#
# Protects against the 2026-10-26 HOK-3316 / PR #1720 incident: the monitor's
# same-head running hold (`status running` + launch head == HEAD → return)
# never consulted liveness, so an idle remediation agent held Ready forever and
# tend skipped the PR as ready-failed:head-mismatch until an operator prompted
# the agent. Also protects: Ready synthesising success from the agent's exit
# (the merge here still waits for Ready's own green-check verdict and handoff),
# and a settled agent with green checks being charged a second remediation.
#
# Also protects against the 2026-11-05 HOK-3415 incident: the remediation
# agent's /tmp hook file was lost to a host reboot after it stopped, and the
# Ready-only disposition (which read nothing else) held it in flight forever.
# The fake agent here clears its hook file after the Stop, so Ready must read
# the agent's own transcript through the shared stage-agent disposition.
#
# CI is modelled per head: a head is red until a rerun was requested for it
# ($FAKE_ROOT/ci-rerun-<head>, written by the remediation agent).
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP ready-remediation-input-exhaustion journey: $reason"
  exit 0
fi

# HOK-3689 follow-up: this journey was not in the pre-HOK-3689 CI matrix.
# Under the new sharded runner's resource contention a single remediation
# cycle averages ~50s wall-clock; three serial remediations plus the
# exhaustion verdict exceed the 50-tick budget here and the 15-minute shard
# backstop. Skip in GitHub Actions until the journey is retuned (bigger
# tick budget + lighter shard coinhabitants); it still runs locally.
if [[ -n "${GITHUB_ACTIONS:-}" ]]; then
  echo "SKIP ready-remediation-input-exhaustion: sharded CI load exceeds tick budget (HOK-3689 follow-up)"
  exit 0
fi

JOURNEY_EXPECT_ATTENTION=1
ISSUE="JRN-7"
# Before journey_init: the tmux server (and so every agent pane) inherits the
# environment at init.
export FAKE_AGENT_SCRIPT_DIR
FAKE_AGENT_SCRIPT_DIR="$(cd "$(dirname "$0")/fixtures/ready-remediation-input-exhaustion/fake-agent" && pwd)"
journey_init ready-remediation-input-exhaustion
# Ready remediation relaunches the task's recorded coder (task_launch_model);
# pin one the way an operator's `--coder-model` does (see ready-fail-remediate).
export WAVEMILL_CODER_MODEL="claude-opus-4-7"
fakes_linear_add_issue "$ISSUE" "Change whose first CI run flakes" Todo

# ── fake CI ────────────────────────────────────────────────────────────────
# Every write holds the gh fake's own state lock, the same lock the
# remediation agent takes for its rerun, and the rerun marker is read under
# it: a verdict computed before the rerun can never overwrite the rerun's
# SUCCESS.

ci_set_pr1() {
  fakes_gh_state '.checks.byPr["1"] = [{name: "unit-tests", conclusion: $c}]' --arg c "$1"
}

CI_LAST=""
ci_tick() {
  local head conclusion
  head="$(jq -r '.prs["1"].headRefName // empty' "$FAKE_GH_STATE" 2>/dev/null)"
  [[ -n "$head" ]] || return 0
  head="$(git --git-dir "$FAKE_GH_ORIGIN" rev-parse -q --verify "refs/heads/$head" 2>/dev/null)" || return 0
  fakes_gh_state_lock
  conclusion=FAILURE
  [[ -e "$FAKE_ROOT/ci-rerun-$head" ]] && conclusion=SUCCESS
  if [[ "$head/$conclusion" != "$CI_LAST" ]]; then
    ci_set_pr1 "$conclusion"
    CI_LAST="$head/$conclusion"
    journey_log "fake CI: ${head:0:7} → $conclusion"
  fi
  fakes_gh_state_unlock
}

fakes_gh_state_lock; ci_set_pr1 FAILURE; fakes_gh_state_unlock

# ── observation ────────────────────────────────────────────────────────────
phase_is() { ci_tick; [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
remediation_launches() { grep -c "phase=coding issue=$ISSUE role=ready-remediation$" "$FAKE_AGENT_LOG" 2>/dev/null || true; }
remediation_launched() { ci_tick; [[ "$(remediation_launches)" -ge 1 ]]; }
ready_remediation_exhausted() { ci_tick; [[ "$(mill_log_count "Ready remediation exhausted")" -gt 0 ]]; }
mill_log_count() {
  sed 's/\x1b\[[0-9;]*[A-Za-z]//g' "$JOURNEY_TMP/logs/mill.log" "$JOURNEY_TMP/logs/status.log" 2>/dev/null \
    | grep -c "$1" || true
}

journey_start_monitor
journey_set_tick_budget 110
journey_wait_until "$ISSUE" 5  "backlog offers $ISSUE" journey_backlog_offers "$ISSUE"
journey_command "select 1"

# Budgets are monitor ticks (passes), not seconds.
journey_wait_until "$ISSUE" 5  "task launched into planning"          phase_is planning
journey_wait_until "$ISSUE" 8  "coding launched"                      phase_is coding
journey_wait_until "$ISSUE" 8  "review launched"                      phase_is review
journey_wait_until "$ISSUE" 10 "red CI made Ready launch remediation" remediation_launched
RED_HEAD="${CI_LAST%%/*}"
# Three serial remediations plus the final exhaustion verdict routinely take
# more than the default 300 s wall-clock safety under sharded CI load; widen
# the window so the tick budget remains the binding limit.
JOURNEY_WAIT_SAFETY_SECONDS=600
journey_wait_until "$ISSUE" 50 "Ready remediation exhausts its input-keyed budget" ready_remediation_exhausted

echo ""
echo "assertions:"
journey_assert "three remediation launches share one failing-check input budget" \
  test "$(remediation_launches)" = "3"
journey_assert "Ready records bounded remediation exhaustion" \
  test "$(mill_log_count "Ready remediation exhausted")" -gt 0
journey_assert "input key does not reset to attempt 1 after remediation commits" \
  bash -c '[[ "$1" == *"attempt 1/3"* && "$1" == *"attempt 2/3"* && "$1" == *"attempt 3/3"* ]]' _ "$(sed 's/\x1b\[[0-9;]*[A-Za-z]//g' "$JOURNEY_TMP/logs/mill.log" "$JOURNEY_TMP/logs/status.log" 2>/dev/null | grep 'Launched ready remediation' || true)"
journey_assert "no PR merges while the failing check remains red" \
  test "$(journey_pr_merged && echo merged || echo open)" = "open"
journey_finish
