#!/usr/bin/env bash
# HOK-3537: "has the sibling merged?" must answer yes after the merged
# sibling's task row has been reaped from workflow-state.json.
#
# The CI incident (journey challenger-dirty-handoff-exhaustion, run
# 46428502204): the primary's PR #1 merged and its row was reaped; the
# challenger's next cleanup asked for its sibling's PR, and the shell lookup's
# `(.tasks[$issue].pr // empty) as $activePr` binding ended the jq filter
# before the terminal-history fallback, so the answer was "no PR".
#
# Every shell caller is driven for real here — no lookup stubs — against a
# real fake-origin repo (tests/fakes/lib.sh), real PRs on the shared gh fake,
# real git worktrees for the surviving arms, and schema-validated state:
#   - get_challenge_sibling_pr / check_challenge_sibling_merged (wavemill-common.sh)
#   - wavemill_terminal_linear_status (terminal-reconciler.sh)
#   - startup_task_eligibility + startup_terminal_preflight's superseded-reason
#     stamp (startup-terminal-preflight.sh)
# The monitor's closed-PR dispatch is driven through monitor_issue_state by the
# lifecycle scenario closed_challenger_sibling_reaped_merged.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SOURCE_REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
# shellcheck source=fakes/lib.sh
source "$SOURCE_REPO_DIR/tests/fakes/lib.sh"
# shellcheck source=lib/state-fixtures.sh
source "$SOURCE_REPO_DIR/tests/lib/state-fixtures.sh"

PASS=0
FAIL=0
pass() { echo "  PASS  $1"; PASS=$((PASS + 1)); }
fail() { echo "  FAIL  $1"; FAIL=$((FAIL + 1)); }
check_eq() {
  local name="$1" expected="$2" actual="$3"
  if [[ "$expected" == "$actual" ]]; then
    pass "$name"
  else
    echo "    expected: $expected"
    echo "    actual:   $actual"
    fail "$name"
  fi
}

command -v jq >/dev/null 2>&1 || { echo "SKIP challenge-sibling-reaped: jq not installed"; exit 0; }

TMP="$(mktemp -d "${TMPDIR:-/tmp}/challenge-sibling-reaped.XXXXXX")"
trap 'fakes_teardown; rm -rf "$TMP"' EXIT
fakes_setup "$TMP/world" "acme/wavemill" main

# -- Real PRs on the fake origin ---------------------------------------------
# open_pr <branch>: commit on a fresh branch, push it, open a PR; prints its number.
open_pr() {
  local branch="$1"
  (
    cd "$FAKE_REPO_DIR"
    git checkout -q -b "$branch" main
    printf '%s\n' "$branch" > "${branch//\//_}.txt"
    git add -A
    git commit -q -m "$branch"
    git push -q origin "$branch"
    git checkout -q main
    gh pr create --head "$branch" --base main --title "$branch" --body "" | sed 's|.*/||'
  )
}
MERGED_PR="$(open_pr task/jrn-6)"
(cd "$FAKE_REPO_DIR" && gh pr merge "$MERGED_PR" --squash >/dev/null)
CLOSED_PR="$(open_pr task/jrn-7)"
(cd "$FAKE_REPO_DIR" && gh pr close "$CLOSED_PR" >/dev/null)
check_eq "fixture: the primary's PR merged" "MERGED" "$(fakes_gh_pr_field "$MERGED_PR" state)"
check_eq "fixture: the other primary's PR closed" "CLOSED" "$(fakes_gh_pr_field "$CLOSED_PR" state)"

# -- Surviving challenger arms: real worktrees with unpublished commits -------
add_arm_worktree() {
  local slug="$1" wt="$TMP/worktrees/$1"
  git -C "$FAKE_REPO_DIR" worktree add -q -b "task/$slug" "$wt" main
  printf 'unpublished %s\n' "$slug" > "$wt/arm.txt"
  git -C "$wt" add arm.txt
  git -C "$wt" commit -q -m "unpublished $slug"
  printf '%s\n' "$wt"
}

STATE_FILE="$TMP/state/workflow-state.json"
arm_row() {
  local issue="$1" pair="$2" slug="$3"
  # A live, non-terminal row: its own fields say nothing terminal, so the
  # startup classification is decided by the sibling lookup alone.
  printf '%s\n' "$issue" phase=coding status=active challenge:=true challengeRole=challenger \
    "challengePairId=$pair" "slug=$slug" "branch=task/$slug" "worktree=$(add_arm_worktree "$slug")"
}
mapfile -t ROW6 < <(arm_row JRN-6_c JRN-6 jrn-6-challenger)
mapfile -t ROW7 < <(arm_row JRN-7_c JRN-7 jrn-7-challenger)
mapfile -t ROW8 < <(arm_row JRN-8_c JRN-8 jrn-8-challenger)
# The primaries' rows are gone: reaped after their PRs settled. Their PRs
# survive only in terminal history, in the shapes the reap writers leave.
fixture_workflow_state "$STATE_FILE" "${ROW6[@]}" -- "${ROW7[@]}" -- "${ROW8[@]}"
node --import tsx --input-type=module - "$STATE_FILE" "$MERGED_PR" "$CLOSED_PR" <<'NODE'
import { readFileSync, writeFileSync } from 'node:fs';
import { buildWorkflowState } from './tests/lib/task-builder.ts';
const [path, merged, closed] = process.argv.slice(2);
const state = JSON.parse(readFileSync(path, 'utf8'));
const { tasks, ...topLevel } = state;
topLevel.terminalTaskHistory = { challengePairs: { 'JRN-6': { primary: { issue: 'JRN-6', prNumber: merged, challengePairId: 'JRN-6', challengeRole: 'primary' } } } };
topLevel.terminalTaskTombstones = { [`JRN-7:${closed}`]: { issue: 'JRN-7', prNumber: closed, challengePairId: 'JRN-7', challengeRole: 'primary' } };
writeFileSync(path, JSON.stringify(buildWorkflowState(tasks, { bare: true, topLevel })));
NODE
check_eq "fixture: no primary row survives" "0" \
  "$(jq '[.tasks | keys[] | select(. == "JRN-6" or . == "JRN-7" or . == "JRN-8")] | length' "$STATE_FILE")"

# -- Production shell libraries ------------------------------------------------
export STATE_FILE
export REPO_DIR="$FAKE_REPO_DIR"
export BASE_BRANCH="main"
export API_TIMEOUT=10
export SESSION="challenge-sibling-reaped"
# shellcheck source=../shared/lib/wavemill-common.sh
source "$SOURCE_REPO_DIR/shared/lib/wavemill-common.sh"
# shellcheck source=../shared/lib/terminal-reconciler.sh
source "$SOURCE_REPO_DIR/shared/lib/terminal-reconciler.sh"
# shellcheck source=../shared/lib/startup-terminal-preflight.sh
source "$SOURCE_REPO_DIR/shared/lib/startup-terminal-preflight.sh"
cd "$FAKE_REPO_DIR"

echo ""
echo "get_challenge_sibling_pr / check_challenge_sibling_merged:"
check_eq "reaped merged sibling: PR found through pair history" "$MERGED_PR" "$(get_challenge_sibling_pr JRN-6_c)"
check_eq "reaped closed sibling: PR found through its tombstone" "$CLOSED_PR" "$(get_challenge_sibling_pr JRN-7_c)"
check_eq "no sibling evidence: no PR" "" "$(get_challenge_sibling_pr JRN-8_c)"
rc=0; check_challenge_sibling_merged JRN-6_c || rc=$?
check_eq "reaped merged sibling reads as merged" "0" "$rc"
rc=0; check_challenge_sibling_merged JRN-7_c || rc=$?
check_eq "reaped closed sibling does not read as merged" "1" "$rc"
rc=0; check_challenge_sibling_merged JRN-8_c || rc=$?
check_eq "unknown sibling does not read as merged" "1" "$rc"

echo ""
echo "terminal reconciler (wavemill_terminal_linear_status):"
check_eq "closed arm with a reaped merged sibling → Done" "Done" \
  "$(wavemill_terminal_linear_status JRN-6_c pr_closed_unmerged || true)"
check_eq "closed arm with a reaped closed sibling → Backlog" "Backlog" \
  "$(wavemill_terminal_linear_status JRN-7_c pr_closed_unmerged || true)"
rc=0; out="$(wavemill_terminal_linear_status JRN-8_c pr_closed_unmerged)" || rc=$?
check_eq "closed arm with an unknown sibling defers (no Linear move)" "1:" "$rc:$out"

echo ""
echo "startup terminal preflight:"
check_eq "reaped merged sibling classifies the arm as resolved" "terminal:challenge_resolved_winner" \
  "$(startup_task_eligibility JRN-6_c)"
check_eq "reaped closed sibling does not resolve the arm" "eligible" \
  "$(startup_task_eligibility JRN-7_c)"
# The preflight run stamps the superseded reason from the sibling lookup. The
# reconcile/cleanup it then requests is out of scope here: record it only.
CLEANUP_REQUESTS=""
cleanup_completed_task() { CLEANUP_REQUESTS+="$1 "; }
WAVEMILL_TERMINAL_RECONCILER_LOADED=0 startup_terminal_preflight "$SESSION" >/dev/null 2>&1
check_eq "superseded reason names the reaped sibling's merged PR" \
  "Primary already merged as PR #$MERGED_PR" \
  "$(jq -r '.tasks["JRN-6_c"].supersededReason // empty' "$STATE_FILE")"
check_eq "the arms' worktrees were not touched by the lookup" "3" \
  "$(git -C "$FAKE_REPO_DIR" worktree list --porcelain | grep -c '^worktree .*/worktrees/jrn-')"

echo ""
echo "Results: $PASS passed, $FAIL failed"
[[ "$FAIL" -eq 0 ]]
