#!/usr/bin/env bash
# Golden journey (HOK-3801): one Ready remediation commit is published exactly
# once. The monitor logs the handoff ("advanced the worktree head ...
# re-running Ready after publication") once for that head, the pre-publish CI
# check (tests/run-ci-required.sh) runs at most once for it, and Ready then
# records its verdict and tend merges with no operator touch.
#
# Protects against the 2026-12-30 HOK-3786 / PR #2035 incident: the disposition
# kept returning `advanced` for an already-pushed remediation head, so every
# monitor pass re-ran settle + publish and, through HOK-3787, the ~29 minute
# pre-publish check, until the PR sat green with Ready never reaching a verdict.
#
# CI is modelled as a function of the PR head's content (as ready-fail-remediate):
# a head lacking the fix line is red, a head carrying it is green.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP ready-remediation-single-publish journey: $reason"
  exit 0
fi

ISSUE="JRN-4"
FIX_LINE="fixed: unit-tests green"
export FAKE_AGENT_SCRIPT_DIR
FAKE_AGENT_SCRIPT_DIR="$(cd "$(dirname "$0")/fixtures/ready-fail-remediate/fake-agent" && pwd)"
journey_init ready-remediation-single-publish
export WAVEMILL_CODER_MODEL="claude-opus-4-7"

# Seed a counting tests/run-ci-required.sh on the integration branch: each
# invocation appends a line to $FAKE_ROOT/ci-required-calls.
export CI_REQUIRED_CALLS="$FAKE_ROOT/ci-required-calls"
: > "$CI_REQUIRED_CALLS"
(
  cd "$FAKE_REPO_DIR"
  git checkout -q "$JOURNEY_INTEGRATION_BRANCH"
  mkdir -p tests
  cat > tests/run-ci-required.sh << 'CI_SCRIPT'
#!/usr/bin/env bash
# Journey-only stub: counts invocations and passes.
echo "call" >> "${CI_REQUIRED_CALLS:?}"
printf '{"ok":true,"failures":[]}\n'
exit 0
CI_SCRIPT
  chmod +x tests/run-ci-required.sh
  git add tests/run-ci-required.sh
  git -c user.name=journey -c user.email=journey@example.invalid \
    commit -q -m "journey: seed counting tests/run-ci-required.sh stub"
  git push -q origin "$JOURNEY_INTEGRATION_BRANCH"
  git checkout -q main
)
fakes_linear_add_issue "$ISSUE" "Change whose remediation head is published once" Todo

ci_verdict_for_head() {
  if git --git-dir "$FAKE_GH_ORIGIN" show "$1:journey-output.txt" 2>/dev/null | grep -qx "$FIX_LINE"; then
    echo SUCCESS
  else
    echo FAILURE
  fi
}
ci_set_pr1() {
  fakes_gh_state_lock
  fakes_gh_state '.checks.byPr["1"] = [{name: "unit-tests", conclusion: $c}]' --arg c "$1"
  fakes_gh_state_unlock
}
CI_LAST=""
ci_tick() {
  local head conclusion
  head="$(jq -r '.prs["1"].headRefName // empty' "$FAKE_GH_STATE" 2>/dev/null)"
  [[ -n "$head" ]] || return 0
  head="$(git --git-dir "$FAKE_GH_ORIGIN" rev-parse -q --verify "refs/heads/$head" 2>/dev/null)" || return 0
  conclusion="$(ci_verdict_for_head "$head")"
  if [[ "$head/$conclusion" != "$CI_LAST" ]]; then
    ci_set_pr1 "$conclusion"
    CI_LAST="$head/$conclusion"
    journey_log "fake CI: ${head:0:7} → $conclusion"
  fi
}
ci_set_pr1 FAILURE

phase_is() { ci_tick; [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
remediation_launches() { grep -c "phase=coding issue=$ISSUE role=ready-remediation" "$FAKE_AGENT_LOG" 2>/dev/null || true; }
remediation_launched() { ci_tick; [[ "$(remediation_launches)" -ge 1 ]]; }
fix_pushed() { ci_tick; [[ "$CI_LAST" == */SUCCESS ]]; }
pr_merged() { ci_tick; journey_pr_merged; }

journey_start_monitor
journey_set_tick_budget 85
journey_wait_until "$ISSUE" 5  "backlog offers $ISSUE" journey_backlog_offers "$ISSUE"
journey_command "select 1"

journey_wait_until "$ISSUE" 5  "task launched into planning"          phase_is planning
journey_wait_until "$ISSUE" 8  "coding launched"                      phase_is coding
journey_wait_until "$ISSUE" 8  "review launched"                      phase_is review
journey_wait_until "$ISSUE" 10 "red CI made Ready launch remediation" remediation_launched
journey_wait_until "$ISSUE" 8  "remediation pushed a green head"      fix_pushed
journey_wait_until "$ISSUE" 15 "PR merged by tend after the fix"      pr_merged
journey_wait_until "$ISSUE" 8  "task reaped after merge"              journey_task_reaped "$ISSUE"

echo ""
echo "assertions:"
journey_assert "exactly one remediation launched" \
  test "$(remediation_launches)" = "1"
journey_assert "the remediation head was handed off exactly once" \
  test "$(journey_mill_log_count "re-running Ready after publication")" = "1"
journey_assert "the pre-publish CI check ran at most once for the one remediation head" \
  bash -c '(( $(wc -l < "$1") <= 1 ))' _ "$CI_REQUIRED_CALLS"
journey_assert "no remediation exhaustion at any point" \
  test "$(journey_mill_log_count "Ready remediation exhausted")" = "0"
journey_assert "the fix line is in the merged head (Ready recorded its verdict on it)" \
  bash -c 'git --git-dir "$1" show "refs/heads/$2:journey-output.txt" | grep -qx "$3"' \
    _ "$FAKE_GH_ORIGIN" "$JOURNEY_INTEGRATION_BRANCH" "$FIX_LINE"
journey_assert_landed "$ISSUE"
journey_assert_session_ownership "$ISSUE" planning coding review ready-remediation review

journey_finish
