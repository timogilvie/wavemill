#!/usr/bin/env bash
# Golden journey (HOK-3796): a PR that passes Ready and then waits for a human
# merge falls behind its base when the integration branch moves. The mill's
# per-pass behind-base sweep refreshes it through updateBranchWithBase within
# one pass, it is never reported mergeable at the stale head, and no operator
# touch is needed.
#
# Protects against: the 2026-12-29 shape — PR #2021 green and MERGEABLE, parked
# unlabelled behind by one commit for ~10 hours because tend never considered
# it and the observer only fires above 5 commits.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP behind-base-awaiting-merge journey: $reason"
  exit 0
fi

ISSUE="JRN-3796"
export FAKE_AGENT_SCRIPT_DIR
FAKE_AGENT_SCRIPT_DIR="$(cd "$(dirname "$0")/fixtures/happy-path/fake-agent" && pwd)"
journey_init behind-base-awaiting-merge
fakes_linear_add_issue "$ISSUE" "PR refreshed while it awaits a human merge" Todo

# A person merges this PR by hand: tend never runs, so only the sweep can move it.
journey_tend_tick_allowed() { return 1; }

journey_start_monitor
journey_set_tick_budget 90
journey_wait_until "$ISSUE" 5 "backlog offers $ISSUE" journey_backlog_offers "$ISSUE"
journey_command "select 1"

pr_exists() { [[ -n "$(fakes_gh_pr_field 1 state)" ]]; }
journey_wait_until "$ISSUE" 40 "review opened PR #1" pr_exists
feature_dir="$(journey_feature_dir "$ISSUE")"
ready_completed() { [[ "$(jq -r '.status // empty' "$feature_dir/.ready-result.json" 2>/dev/null || true)" == "completed" ]]; }
journey_wait_until "$ISSUE" 25 "Ready completes and the PR waits for a human" ready_completed

pr_head() { git --git-dir "$FAKE_GH_ORIGIN" rev-parse "refs/heads/$(fakes_gh_pr_field 1 headRefName)" 2>/dev/null; }
STALE_HEAD="$(pr_head)"
fakes_repo_commit "$JOURNEY_INTEGRATION_BRANCH" behind-base-advance.txt advanced "advance integration while the PR waits"
BASE_TIP="$(git --git-dir "$FAKE_GH_ORIGIN" rev-parse "refs/heads/$JOURNEY_INTEGRATION_BRANCH")"

# The window under test opens here: the base has advanced and CI has not yet
# gone green at a head that contains it. Model the push-triggered CI run as
# pending until the refreshed head exists.
fakes_gh_state '.checks.byPr["1"] = [{name:"ci",conclusion:"PENDING"}]'
# Every wm:ready write (add or remove) the mill made, from its own label-write
# ledger (shared/lib/label-write-ledger.ts) — not a log-text grep, since no
# production path logs the literal phrase "ready to merge".
ready_label_writes() {
  local ledger="$REPO_DIR/.wavemill/label-writes.jsonl" writes=0 held
  if [[ -f "$ledger" ]]; then
    writes="$(jq -s '[.[] | select(.label == "wm:ready" and .action == "labeled")] | length' "$ledger")"
  fi
  # Also count the label as currently held on the PR, so a write that bypassed
  # the ledger still moves the count.
  held="$(jq -r '[.prs["1"].labels // [] | .[] | (if type == "object" then .name else . end) | select(. == "wm:ready")] | length' "$FAKE_GH_STATE")"
  echo $((writes + held))
}
READY_LINES_AT_ADVANCE="$(ready_label_writes)"

refreshed() { journey_mill_logged "outcome=refreshed"; }
journey_wait_until "$ISSUE" 25 "the sweep refreshes the behind PR" refreshed

REFRESHED_HEAD="$(pr_head)"
READY_LINES_AT_REFRESH="$(ready_label_writes)"

# CI goes green at the refreshed head; the sweep then sees the PR contain its base.
fakes_gh_state '.checks.byPr["1"] = [{name:"ci",conclusion:"SUCCESS"}]'
ci_green_at_new_head() {
  [[ "$(jq -r '.checks.byPr["1"][0].conclusion // empty' "$FAKE_GH_STATE")" == "SUCCESS" ]] \
    && [[ "$(pr_head)" == "$REFRESHED_HEAD" ]] \
    && journey_mill_logged "[behind-base] pr=1 issue=$ISSUE verdict=contains-base outcome=noop"
}
journey_wait_until "$ISSUE" 25 "CI is green at the refreshed head and the sweep sees it contains the base" ci_green_at_new_head
READY_LINES_AT_GREEN="$(ready_label_writes)"

echo ""
echo "assertions:"
journey_assert "the PR head moved" test "$REFRESHED_HEAD" != "$STALE_HEAD"
journey_assert "the new head contains the base tip" \
  git --git-dir "$FAKE_GH_ORIGIN" merge-base --is-ancestor "$BASE_TIP" "$REFRESHED_HEAD"
journey_assert "the sweep logged the behind verdict for PR #1" journey_mill_logged "[behind-base] pr=1 issue=$ISSUE verdict=behind"
journey_assert "CI went green at the refreshed head, not the stale one" test "$(pr_head)" = "$REFRESHED_HEAD"
journey_assert "no wm:ready label write between the base advance and green CI at the new head" \
  test "$READY_LINES_AT_GREEN" -eq "$READY_LINES_AT_ADVANCE" -a "$READY_LINES_AT_REFRESH" -eq "$READY_LINES_AT_ADVANCE"
journey_assert "the refresh needed no operator approval" test "$(journey_approval_count)" -le 1
journey_finish
