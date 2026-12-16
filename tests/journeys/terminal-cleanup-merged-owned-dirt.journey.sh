#!/usr/bin/env bash
# Golden journey: the unattended inbox archives tracked review evidence and
# reaps a merged task whose local task branch has been rebased onto integration.
set -euo pipefail
source "$(dirname "$0")/harness.sh"
source "$JOURNEY_INSTALL_DIR/tests/lib/state-fixtures.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then echo "SKIP terminal-cleanup-merged-owned-dirt journey: $reason"; exit 0; fi

ISSUE="JRN-1"
SLUG="jrn-1-terminal-cleanup-owned-evidence"
BRANCH="task/$SLUG"
journey_init terminal-cleanup-merged-owned-dirt

# Create a PR head with the tracked evidence, then replay its identical change
# onto integration with a different commit identity. The task branch starts at
# this rebased integration head and carries one unique local commit, so cleanup
# must identify and archive that commit as well as the tracked evidence.
mkdir -p "$REPO_DIR/features/$SLUG"
printf '{"stage":"review","status":"completed","artifacts":{"type":"review","verdict":"ready"}}\n' > "$REPO_DIR/features/$SLUG/.review-result.json"
git -C "$REPO_DIR" add -f "features/$SLUG/.review-result.json"
git -C "$REPO_DIR" commit -q -m "PR review result"
PR_HEAD="$(git -C "$REPO_DIR" rev-parse HEAD)"
INTEGRATION_PARENT="$(git -C "$REPO_DIR" rev-parse HEAD^)"
git -C "$REPO_DIR" checkout -q "$JOURNEY_INTEGRATION_BRANCH"
git -C "$REPO_DIR" reset -q --hard "$INTEGRATION_PARENT"
mkdir -p "$REPO_DIR/features/$SLUG"
printf '{"stage":"review","status":"completed","artifacts":{"type":"review","verdict":"ready"}}\n' > "$REPO_DIR/features/$SLUG/.review-result.json"
git -C "$REPO_DIR" add -f "features/$SLUG/.review-result.json"
git -C "$REPO_DIR" commit -q -m "rebased review result on integration"
git -C "$REPO_DIR" push -q origin "$JOURNEY_INTEGRATION_BRANCH"
BASE_SHA="$(git -C "$REPO_DIR" rev-parse "refs/remotes/origin/$JOURNEY_INTEGRATION_BRANCH")"
fakes_origin_branch "$BRANCH" "$JOURNEY_INTEGRATION_BRANCH"
fakes_gh_state '.prs["1"] = {number: 1, title: "JRN-1 merged cleanup evidence", body: "", headRefName: $branch, baseRefName: $base,
  headRefOid: $head, observedHead: $head, state: "MERGED", isDraft: false, labels: [], createdAt: "2026-12-14T10:00:00Z",
  updatedAt: "2026-12-14T11:00:00Z", mergedAt: "2026-12-14T11:00:00Z", mergeCommitOid: $sha} | .nextPr = 2' \
  --arg branch "$BRANCH" --arg base "$JOURNEY_INTEGRATION_BRANCH" --arg head "$PR_HEAD" --arg sha "$BASE_SHA"
fakes_linear_add_issue "$ISSUE" "Exercise terminal cleanup evidence archive" Done

WORKTREE="$WORKTREE_ROOT/$SLUG"
git -C "$REPO_DIR" worktree add -q -b "$BRANCH" "$WORKTREE" "$BASE_SHA"
printf 'local commit after the integration rebase\n' > "$WORKTREE/local-residue.txt"
git -C "$WORKTREE" add local-residue.txt
git -C "$WORKTREE" commit -q -m "local commit after integration rebase"
LOCAL_HEAD="$(git -C "$WORKTREE" rev-parse HEAD)"
[[ "$LOCAL_HEAD" != "$PR_HEAD" ]]
printf '{"stage":"review","status":"completed","artifacts":{"type":"review","verdict":"ready","cleanupResidue":true}}\n' > "$WORKTREE/features/$SLUG/.review-result.json"
fixture_workflow_state "$STATE_FILE" "$ISSUE" \
  slug="$SLUG" branch="$BRANCH" worktree="$WORKTREE" pr=1 status=merged phase=done \
  lifecycle:="$(jq -cn --arg base "$JOURNEY_INTEGRATION_BRANCH" '{schemaVersion: 1, workflowOutcome: "merged", resourceDisposition: "verification-required", retention: {reason: "verification-required"}, launchContract: {baseBranch: $base, remoteBranchDeletionPolicy: {allowed: false, mode: "manual-verification"}}}')"

journey_start_monitor
journey_set_tick_budget 30
row_gone() { [[ "$(jq -r --arg i "$ISSUE" '.tasks[$i] // empty' "$STATE_FILE")" == "" ]]; }
journey_wait_until "$ISSUE" 10 "merged task reaped by the unattended inbox" row_gone

archive_dir="$REPO_DIR/.wavemill/evals/artifacts/$ISSUE"
archived_review="$(find "$archive_dir" -name '.review-result.json' -print -quit 2>/dev/null || true)"
archived_bundle="$(find "$archive_dir" -name 'unpublished.bundle' -print -quit 2>/dev/null || true)"
held_lines="$(sed 's/\x1b\[[0-9;]*[A-Za-z]//g' "$JOURNEY_TMP/logs/monitor.out" "$JOURNEY_TMP/logs/status.log" 2>/dev/null | grep "$ISSUE cleanup held" || true)"
journey_assert "task evidence archived before release" test -n "$archived_review"
journey_assert "rebased local unique commit included in residue bundle" test -n "$archived_bundle"
journey_assert "residue bundle contains local branch head" git bundle list-heads "$archived_bundle" "$LOCAL_HEAD"
journey_assert "tracked review evidence removed after capture" test ! -e "$WORKTREE/features/$SLUG/.review-result.json"
journey_assert "no cleanup held episode was logged" test -z "$held_lines"
journey_assert_no_unhandled_fake_calls
journey_finish
