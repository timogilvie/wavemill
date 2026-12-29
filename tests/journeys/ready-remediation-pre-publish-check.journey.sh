#!/usr/bin/env bash
# Golden journey: a remediation head that fails the pre-publish CI check is
# NOT pushed (HOK-3787). The monitor merges the pre-publish failures into the
# ready result and relaunches remediation. The second attempt passes the check,
# the head reaches GitHub, CI succeeds, and the PR merges.
#
# Protects against: the pre-publish CI check exit 14 path being bypassed (head
# pushed before local suite passes), the monitor silently dropping the new
# failure info (second remediation launched without prePublishCiCheckFailed in
# the ready result), and the retry budget being skipped for the refused publish.
#
# CI is modelled as a function of the PR head's content: any head without the
# FIX_LINE reports FAILURE; a head with it reports SUCCESS.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP ready-remediation-pre-publish-check journey: $reason"
  exit 0
fi

ISSUE="JRN-5"
FIX_LINE="fixed: all-suites green"
export FAKE_AGENT_SCRIPT_DIR
FAKE_AGENT_SCRIPT_DIR="$(cd "$(dirname "$0")/fixtures/ready-remediation-pre-publish-check/fake-agent" && pwd)"
journey_init ready-remediation-pre-publish-check
# Ready remediation relaunches the task's recorded coder (task_launch_model).
export WAVEMILL_CODER_MODEL="claude-opus-4-7"

# ── Seed tests/run-ci-required.sh in the fake repo ───────────────────────────
# The task worktree is a checkout of FAKE_GH_ORIGIN; it has only the files
# committed there. tools/publish-stage-head.ts looks for
# `<worktree>/tests/run-ci-required.sh` — without this seed the script is
# missing and the check fails closed with zero failure names (ENOENT path),
# leaving the one-shot override file unconsumed.
(
  # Seed tests/run-ci-required.sh on auto/integration so the task worktree
  # (cloned from origin/auto/integration) has the script. tools/publish-stage-head.ts
  # looks for <worktree>/tests/run-ci-required.sh; without it the check fails
  # closed with status 127 and zero failure names, leaving the one-shot
  # override file unconsumed.
  cd "$FAKE_REPO_DIR"
  git checkout -q "$JOURNEY_INTEGRATION_BRANCH"
  mkdir -p tests
  cat > tests/run-ci-required.sh << 'CI_SCRIPT'
#!/usr/bin/env bash
# Journey-only stub: respects WAVEMILL_PRE_PUBLISH_CI_CHECK_RESULT_FILE
# (one-shot fail override) and WAVEMILL_RUN_RELATED_FAKE_RUNNER (fake pass).
while [[ $# -gt 0 ]]; do
  case "$1" in --timeout-seconds=*) shift ;; --timeout-seconds) shift 2 ;; *) shift ;; esac
done
if [[ -n "${WAVEMILL_PRE_PUBLISH_CI_CHECK_RESULT_FILE:-}" && \
      -f "$WAVEMILL_PRE_PUBLISH_CI_CHECK_RESULT_FILE" ]]; then
  WAVEMILL_PRE_PUBLISH_CI_CHECK_RESULT="$(cat "$WAVEMILL_PRE_PUBLISH_CI_CHECK_RESULT_FILE")"
  rm -f "$WAVEMILL_PRE_PUBLISH_CI_CHECK_RESULT_FILE"
fi
if [[ -n "${WAVEMILL_PRE_PUBLISH_CI_CHECK_RESULT:-}" && \
      "${WAVEMILL_PRE_PUBLISH_CI_CHECK_RESULT}" != "pass" && \
      "${WAVEMILL_PRE_PUBLISH_CI_CHECK_RESULT}" == fail:* ]]; then
  names="${WAVEMILL_PRE_PUBLISH_CI_CHECK_RESULT#fail:}"
  json="$(printf '%s' "$names" | python3 -c \
    'import json,sys; print(json.dumps([n.strip() for n in sys.stdin.read().split(",") if n.strip()]))')"
  printf '{"ok":false,"failures":%s}\n' "$json"; exit 1
fi
printf '{"ok":true,"failures":[]}\n'; exit 0
CI_SCRIPT
  chmod +x tests/run-ci-required.sh
  git add tests/run-ci-required.sh
  git -c user.name=journey -c user.email=journey@example.invalid \
    commit -q -m "journey: seed tests/run-ci-required.sh stub"
  git push -q origin "$JOURNEY_INTEGRATION_BRANCH"
  git checkout -q main
)

# ── Pre-publish CI check: one-shot fail override ──────────────────────────────
# The first call to run-ci-required.sh reads this file (exits 1, reporting
# "unit-shard-2" and "shell-shard-1" as failing), then deletes it. Subsequent
# calls fall through to WAVEMILL_RUN_RELATED_FAKE_RUNNER (set by fakes_setup)
# and pass immediately.
export WAVEMILL_PRE_PUBLISH_CI_CHECK_RESULT_FILE="$FAKE_ROOT/pre-publish-ci-check-result"
printf 'fail:unit-shard-2,shell-shard-1\n' > "$WAVEMILL_PRE_PUBLISH_CI_CHECK_RESULT_FILE"

fakes_linear_add_issue "$ISSUE" "Change whose first remediation fails pre-publish CI" Todo

# ── fake CI ────────────────────────────────────────────────────────────────
# Same pattern as ready-fail-remediate: CI result tracks the pushed head's
# content. Only the second remediation's head carries FIX_LINE, so it alone
# turns CI green.
ci_verdict_for_head() {
  local head="$1"
  if git --git-dir "$FAKE_GH_ORIGIN" show "$head:journey-output.txt" 2>/dev/null | grep -qx "$FIX_LINE"; then
    echo SUCCESS
  else
    echo FAILURE
  fi
}

ci_set_pr1() {
  local conclusion="$1"
  fakes_gh_state_lock
  fakes_gh_state '.checks.byPr["1"] = [{name: "unit-tests", conclusion: $c}]' --arg c "$conclusion"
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

# ── observation helpers ───────────────────────────────────────────────────────
phase_is() { ci_tick; [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
remediation_launches() { grep -c "phase=coding issue=$ISSUE role=ready-remediation" "$FAKE_AGENT_LOG" 2>/dev/null || true; }
remediation_launched()         { ci_tick; [[ "$(remediation_launches)" -ge 1 ]]; }
second_remediation_launched()  { ci_tick; [[ "$(remediation_launches)" -ge 2 ]]; }
fix_pushed() { ci_tick; [[ "$CI_LAST" == */SUCCESS ]]; }
pr_merged()  { ci_tick; journey_pr_merged; }

journey_start_monitor
journey_set_tick_budget 110
journey_wait_until "$ISSUE" 5  "backlog offers $ISSUE"              journey_backlog_offers "$ISSUE"
journey_command "select 1"

journey_wait_until "$ISSUE" 5  "task launched into planning"        phase_is planning
journey_wait_until "$ISSUE" 8  "coding launched"                    phase_is coding
journey_wait_until "$ISSUE" 8  "review launched"                    phase_is review
journey_wait_until "$ISSUE" 10 "first remediation launched"         remediation_launched
journey_wait_until "$ISSUE" 15 "pre-publish CI check failed logged" \
  journey_mill_logged "pre-publish CI check failed for"
journey_wait_until "$ISSUE" 15 "second remediation launched"        second_remediation_launched
journey_wait_until "$ISSUE" 15 "fix head pushed (CI SUCCESS)"       fix_pushed
journey_wait_until "$ISSUE" 15 "PR merged after fix"                pr_merged
journey_wait_until "$ISSUE" 8  "task reaped after merge"            journey_task_reaped "$ISSUE"

echo ""
echo "assertions:"

FEATURE_DIR="$(journey_feature_dir "$ISSUE" 2>/dev/null || true)"

journey_assert "one-shot override file was consumed on the first pre-publish check" \
  bash -c '[[ ! -f "$1" ]]' _ "$WAVEMILL_PRE_PUBLISH_CI_CHECK_RESULT_FILE"

journey_assert "exactly two remediations were launched" \
  test "$(remediation_launches)" = "2"

journey_assert "ready result records prePublishCiCheckFailed" \
  bash -c 'jq -e .artifacts.prePublishCiCheckFailed "$1/.ready-result.json" >/dev/null 2>&1' _ "$FEATURE_DIR"

journey_assert "the mill logged the pre-publish failure count" \
  journey_mill_logged "failure(s) into ready result for relaunch"

journey_assert "the fix line is in the merged head" \
  bash -c 'git --git-dir "$1" show "refs/heads/$2:journey-output.txt" | grep -qx "$3"' \
    _ "$FAKE_GH_ORIGIN" "$JOURNEY_INTEGRATION_BRANCH" "$FIX_LINE"

journey_assert_landed "$ISSUE"
journey_assert_session_ownership "$ISSUE" planning coding review ready-remediation ready-remediation review

journey_finish
