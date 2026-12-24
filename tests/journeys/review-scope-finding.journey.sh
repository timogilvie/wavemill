#!/usr/bin/env bash
# Golden journey (HOK-3545): a review whose edit the scope guard refuses
# reaches a verdict in the same review stage, and the refused path goes back
# to coding as a typed finding — never an agent exit without a result.
#
# Before HOK-3545 the prompt told the reviewer to exit on a refusal. The stage
# settled without a result (agent-idle-after-launch), HOK-3457's stop record
# sent the task back to coding, coding committed the reviewer's file, and the
# next review started over (HOK-3480: five review launches, no verdict).
#
# Oracles (none of them is "the PR merged"):
#   - the first review ran the real guard, was refused, restored the path with
#     the commands the guard printed and re-ran the guard to a pass;
#   - that review recorded a scope-violation finding, the monitor failed the
#     review stage on it and relaunched coding through code-failure
#     (failure kind review-scope-finding), with no review settling without a
#     result;
#   - the remediation completed at the refused head without a commit, review
#     relaunched, and the task was not treated as a no-PR terminal error;
#   - the refused file never landed and no operator was needed.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP review-scope-finding journey: $reason"
  exit 0
fi

ISSUE="JRN-3546"
export FAKE_AGENT_SCRIPT_DIR
FAKE_AGENT_SCRIPT_DIR="$(cd "$(dirname "$0")/fixtures/review-scope-finding/fake-agent" && pwd)"
journey_init review-scope-finding
journey_set_approval_budget 1
# The journey repo is intentionally minimal. Seed a tracked ratchet entry in
# integration so the reviewer can lower it after its launch baseline, while
# the coding stage puts journey-output.txt in task scope.
(
  cd "$REPO_DIR"
  git checkout -q "$JOURNEY_INTEGRATION_BRANCH"
  mkdir -p tools
  printf 'journey-output.txt 4  # review-scope-finding ratchet probe\n' > tools/retry-sentinel-allowlist.txt
  git add tools/retry-sentinel-allowlist.txt
  git -c user.name=journey -c user.email=journey@example.invalid commit -q -m 'seed ratchet allowlist for scope journey'
  git push -q origin "$JOURNEY_INTEGRATION_BRANCH"
  git checkout -q main
  git merge -q --ff-only "origin/$JOURNEY_INTEGRATION_BRANCH"
  git push -q origin main
)
fakes_linear_add_issue "$ISSUE" "Record journey output" Todo

journey_start_monitor
journey_set_tick_budget 40

phase_is() { [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
# Detect the relaunch from the agent CLI's own launch line: the fixture's
# relaunch line is written after the fake's startup sleep, and a relaunched
# coder can be torn down before then on a slow runner.
coding_relaunched() { test "$(grep -c "phase=coding issue=$ISSUE wt=" "$FAKE_AGENT_LOG" 2>/dev/null)" -ge 2; }
# The refusal's obligations must have been recorded and be readable: the
# monitor stores the record-obligations output on the failed review as
# artifacts.openBlockers. The ledger writer removes an empty ledger, so an
# absent ledger is only accepted alongside that recorded empty account; a
# ledger that exists must parse. Neither may name the scope refusal.
scope_obligation_absent() {
  local feature_dir review ledger
  feature_dir="$(journey_feature_dir "$ISSUE")" || return 1
  review="$feature_dir/.review-result.json"
  ledger="$feature_dir/.review-blocker-obligations.json"
  local is_scope='select(.category == "scope-violation" or ((.location // "") + " " + (.description // "") | contains("docs/workflow-definitions.md")))'
  jq -e '.artifacts.failureKind == "review-scope-finding" and (.artifacts.openBlockers | type == "array")' \
    "$review" >/dev/null 2>&1 || return 1
  jq -e "[.artifacts.openBlockers[] | $is_scope] | length == 0" "$review" >/dev/null || return 1
  [[ ! -e "$ledger" ]] && return 0
  jq -e "(.obligations | type == \"array\") and ([.obligations[] | $is_scope] | length == 0)" "$ledger" >/dev/null 2>&1
}

journey_wait_until "$ISSUE" 5  "backlog offers $ISSUE" journey_backlog_offers "$ISSUE"
journey_command "select 1"
journey_wait_until "$ISSUE" 5  "task launched into planning"         phase_is planning
journey_wait_until "$ISSUE" 10 "coding launched"                     phase_is coding
journey_wait_until "$ISSUE" 8  "review launched"                     phase_is review
journey_wait_until "$ISSUE" 20 "coding relaunched on the finding"    coding_relaunched
journey_assert "the scope refusal created no blocker obligation" scope_obligation_absent
journey_wait_until "$ISSUE" 30 "task reached Ready after scope remediation" phase_is ready
journey_assert "the completed review verdict is passing" \
  jq -e '.artifacts.verdict == "ready" or .artifacts.verdict == "approved" or .artifacts.verdict == "pass"' "$(journey_feature_dir "$ISSUE")/.review-result.json" >/dev/null
journey_wait_until "$ISSUE" 30 "PR merged by tend"                   journey_pr_merged
journey_wait_until "$ISSUE" 8  "task reaped after merge"             journey_task_reaped "$ISSUE"

echo ""
echo "assertions:"
journey_assert "the real guard refused the reviewer's edit" \
  grep -q "review-guard issue=$ISSUE rc=1$" "$FAKE_AGENT_LOG"
journey_assert "the real guard admitted a post-baseline ratchet decrease" \
  grep -q "review-ratchet-guard issue=$ISSUE rc=[03]$" "$FAKE_AGENT_LOG"
journey_assert "the real guard admitted deletion of the last ratchet row" \
  grep -q "review-ratchet-delete-guard issue=$ISSUE rc=[03]$" "$FAKE_AGENT_LOG"
journey_assert "the passing review admitted the deleted last ratchet row" \
  grep -q "review-ratchet-delete-final issue=$ISSUE rc=[03]$" "$FAKE_AGENT_LOG"
journey_assert "the completed review ran with the last ratchet row deleted" \
  test "$(journey_agent_launch_count "$ISSUE" review)" = "2"
journey_assert "the task completed with a passing verdict" \
  test "$(journey_task_field "$ISSUE" phase)" = "done" -o "$(journey_task_field "$ISSUE" status)" = "completed"
journey_assert "no scope-stop record was written for the ratchet deletion" \
  bash -c '! test -e "$1/.review-scope-stop.json"' _ "$(journey_feature_dir "$ISSUE")"
journey_assert "no review-scope obligation remains" \
  bash -c '! test -f "$1/.review-blocker-obligations.json" || ! jq -e ".obligations[]? | select(.category == \\\"review-scope\\\" or .category == \\\"scope-violation\\\")" "$1/.review-blocker-obligations.json" >/dev/null' _ "$(journey_feature_dir "$ISSUE")"
journey_assert "zero operator touches beyond the required plan approval" \
  test "$(journey_approval_count)" = "1"
journey_assert "the guard printed the restore command for the refused path" \
  grep -q "guard:   git rm -f --quiet -- 'docs/workflow-definitions.md'" "$FAKE_AGENT_LOG"
journey_assert "after the restore the guard passed in the same review" \
  grep -q "review-guard-recheck issue=$ISSUE rc=[03]$" "$FAKE_AGENT_LOG"
journey_assert "the monitor failed the review on the recorded finding" \
  journey_mill_logged "review refused on fixable findings (review-scope-finding"
journey_assert "coding was relaunched through code-failure on the finding" \
  journey_mill_logged "coding failed (review-scope-finding, code-failure)"
journey_assert "no review settled without a result" \
  journey_mill_not_logged "settled without a result"
journey_assert "the agent CLI got exactly two review launches (one per coding head)" \
  test "$(journey_agent_launch_count "$ISSUE" review)" = "2"
journey_assert "coding remediation committed the admitted ratchet deletion" \
  grep -q "ratchet-remediation-commit issue=$ISSUE head=" "$FAKE_AGENT_LOG"
journey_assert "no-PR error was not raised after same-head remediation" \
  journey_mill_not_logged "Agent exited without creating PR"
journey_assert "no-PR (no-PR-created form) error was not raised" \
  journey_mill_not_logged "No PR created"
journey_assert "the refused file never landed on integration" \
  bash -c '! git --git-dir "$1" cat-file -e "refs/heads/$2:docs/workflow-definitions.md" 2>/dev/null' \
    _ "$FAKE_GH_ORIGIN" "$JOURNEY_INTEGRATION_BRANCH"
journey_assert "no operator attention needed" test "$JOURNEY_SAW_ATTENTION" = "0"
journey_assert "zero operator touches beyond the required plan approval" \
  test "$(journey_approval_count)" = "1"
journey_assert_landed "$ISSUE"

journey_finish
