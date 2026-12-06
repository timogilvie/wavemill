#!/usr/bin/env bash
# wavemill-test-suite: none
# HOK-3602: this journey exercised the now-deleted coding-dirty-handoff path.
# Replace with tests/journeys/stage-exit-settle.journey.sh (Phase 5).

# Golden journey (HOK-3454): a challenger's coder leaves a dirty tree twice at
# the same head, exhausting the coding-dirty-handoff bounded retry
# (HOK-3128). The challenger is quarantined and terminalized through
# `mark_task_aborted_for_cleanup` (shared/lib/wavemill-monitor.sh), the same
# writer that stamped the real HOK-3424_c challenger row.
#
# HOK-3528: the pass that escalates the arm does not release it. Later passes
# run `cleanup_aborted_challenge_arm` on the canonical verdict:
#   1. escalation pass  -- terminal stamp only; worktree and dirt untouched.
#   2. next pass        -- archive-and-reap: the dirty output is archived and
#                          released from the worktree; the arm is then retained
#                          by the physical guard because its commits were never
#                          pushed and its sibling has not merged.
#   3. sibling merged   -- the unpublished head is archived to
#                          refs/archive/wavemill/<arm> and the arm is reaped.
#
# HOK-3537: step 3 is driven in the order the CI incident hit. The merged
# primary's task row is reaped first; only then may the challenger's cleanup
# decide. The origin refuses the arm's archive push until the primary's row is
# gone, so the decision that finally reaps the arm has to find the merged
# sibling PR in terminal history, not in a live row.
#
# Protects against: this writer flipping `workflowOutcome` to a terminal
# value without `retention` while `resourceDisposition` still requires it --
# the exact invalid-pair signature the task-record write guard shadow-logged
# for HOK-3424_c. No other golden journey drives this writer:
# challenge-pair-eval only exercises `cleanup_merged_primary_challenge_task`
# (the winner/loser comparison path); operator-abort.journey.sh only
# exercises the TS abort-task recorder.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP challenger-dirty-handoff-exhaustion journey: $reason"
  exit 0
fi

FIXTURE_DIR="$(cd "$(dirname "$0")/fixtures/challenger-dirty-handoff-exhaustion" && pwd)"
# shellcheck source=../../shared/lib/task-identity.sh
source "$JOURNEY_INSTALL_DIR/shared/lib/task-identity.sh"

ISSUE="JRN-6"
CHALLENGER="$(task_identity_challenger_id "$ISSUE")"
# The two coder models the pair may draw (both resolve to the claude CLI).
POOL_MODELS=(claude-sonnet-4-6 claude-haiku-4-5-20251001)

# Before journey_init: the tmux server (and so every agent pane) inherits the
# environment at init. The exit grace (default 120s) guards a live agent that
# writes the marker and then commits; it is wall-clock, not tick-clock, and
# the fake agent's exit is already final, so waiting it out would only burn
# the journey budget.
export WAVEMILL_CODING_DIRTY_HANDOFF_GRACE_SECONDS=0
export FAKE_AGENT_SCRIPT_DIR="$FIXTURE_DIR/fake-agent"
journey_init challenger-dirty-handoff-exhaustion
fakes_linear_add_issue "$ISSUE" "Challenger leaves a dirty tree" Todo

# Challenge on: every task rolls an implementation-stage pair. Every other
# coder in the registry is excluded so the pair is drawn from POOL_MODELS.
exclusions="$(cd "$JOURNEY_INSTALL_DIR" && node --import tsx -e '
  const { listEffectiveModelsForStage } = await import("./shared/lib/effective-models.ts");
  const keep = new Set(process.argv.slice(1));
  const out = [...new Set([
    ...listEffectiveModelsForStage("coding").models,
    ...listEffectiveModelsForStage("planning").models,
  ])]
    .filter((m) => !keep.has(m))
    .map((model) => ({ model, reason: "challenger-dirty-handoff-exhaustion journey: keep the pair on the fake claude CLI" }));
  console.log(JSON.stringify(out));
' "${POOL_MODELS[@]}")"
# The eval judge is pinned to a Claude model served by the shared judge shim
# (the challenge-pair journey's): the surviving primary is eval'd before it
# may merge, and the built-in default judge runs on the codex CLI, which has
# no shared fake and would reach the real network.
journey_write_config "$(jq -cn --argjson ex "$exclusions" '{
  challenge: {enabled: true, rate: 1, stageWeights: {implementation: 1}, autoMergeWinner: true},
  modelExclusions: $ex,
  eval: {judge: {model: "claude-sonnet-5", provider: "anthropic"}}
}')"
unset WAVEMILL_DISABLE_CHALLENGE
printf 'CHALLENGE_AUTO_MERGE=true\n' >> "$MONITOR_ENV"
# A retained terminal arm is re-checked at most once per wall-clock interval
# (default 600s). The journey runs on monitor ticks, so let the retained arm
# be re-checked on the pass after its sibling merges instead of waiting it out.
printf 'WAVEMILL_RETAINED_CHECK_INTERVAL_SECONDS=0\n' >> "$MONITOR_ENV"
# A deferred cleanup is retried on a wall-clock backoff (30s doubling, five
# attempts). The journey holds the arm across the primary's reap and counts
# monitor passes, so let every pass retry and keep the attempt budget out of
# reach instead of racing the backoff.
printf 'WAVEMILL_CLEANUP_EPISODE_BACKOFF_BASE_SECONDS=1\n' >> "$MONITOR_ENV"
printf 'WAVEMILL_CLEANUP_EPISODE_BACKOFF_CAP_SECONDS=1\n' >> "$MONITOR_ENV"
printf 'WAVEMILL_CLEANUP_EPISODE_MAX_ATTEMPTS=1000\n' >> "$MONITOR_ENV"
# Ahead of the shared fake for the monitor's children (the eval job) only;
# agent panes keep the plain fake.
export PATH="$JOURNEY_INSTALL_DIR/tests/journeys/fixtures/challenge-pair-eval/bin:$PATH"

journey_start_monitor
journey_set_tick_budget 90
journey_wait_until "$ISSUE" 5  "backlog offers $ISSUE" journey_backlog_offers "$ISSUE"
journey_command "select 1"

field() { journey_task_field "$1" "$2"; }
phase_is() { [[ "$(field "$ISSUE" phase)" == "$1" ]]; }
challenger_launched() { [[ -n "$(field "$CHALLENGER" slug)" ]]; }
mill_log_count() {
  sed 's/\x1b\[[0-9;]*[A-Za-z]//g' "$JOURNEY_TMP/logs/monitor.out" "$JOURNEY_TMP/logs/status.log" 2>/dev/null \
    | grep -c "$1" || true
}
dirty_handoff_relaunched() { [[ "$(mill_log_count "coding-dirty-handoff relaunch (agent exited")" -ge 1 ]]; }
challenger_quarantined_count() { mill_log_count "coding-dirty-handoff exhausted: challenger quarantined"; }
dirty_handoff_exhausted() { [[ "$(challenger_quarantined_count)" -ge 1 ]]; }
challenger_lifecycle() { jq -c --arg c "$CHALLENGER" '.tasks[$c].lifecycle // {}' "$STATE_FILE" 2>/dev/null; }
challenger_lifecycle_field() { challenger_lifecycle | jq -r "$1 // empty"; }
challenger_retention_stamped() { [[ -n "$(challenger_lifecycle_field .retention.reason)" ]]; }
challenger_worktree_exists() {
  local wt
  wt="$(field "$CHALLENGER" worktree)"
  [[ -n "$wt" && -d "$wt" ]]
}
# The reap predicate must settle on the final log line, not just the state
# removal. `cleanup_aborted_challenge_arm` writes the "Complete" log a few
# lines after `remove_task_state`; polling the state file alone can observe
# the row gone before that log has reached STATUS_LOG_FILE, which turns the
# subsequent cleanup-path assertion into a flake. Gating on both pins the
# wait to the end of the function. (HOK-3543)
challenger_reaped() {
  ! jq -e --arg c "$CHALLENGER" '.tasks[$c] != null' "$STATE_FILE" >/dev/null 2>&1 \
    && [[ "$(mill_log_count "$CHALLENGER: Complete (aborted challenge cleanup)")" -ge 1 ]]
}
# The first residue archive: the one taken while the dirt was still in the tree.
challenger_residue_archive() {
  find "$REPO_DIR/.wavemill/evals/artifacts/$CHALLENGER/retired-arm-residue" \
    -name index.json -type f 2>/dev/null | sort | head -1 | sed 's|/index.json$||'
}
challenger_residue_archived() { [[ -n "$(challenger_residue_archive)" ]]; }
challenger_retained_after_archive() {
  [[ "$(mill_log_count "$CHALLENGER aborted challenge cleanup deferred by physical step")" -ge 1 ]]
}
challenger_archive_ref() {
  git --git-dir "$FAKE_GH_ORIGIN" rev-parse --verify --quiet "refs/archive/wavemill/$CHALLENGER" 2>/dev/null || true
}

# The fake origin is a real bare repository. While this hook is installed it
# refuses the one push the abandon authority performs (the arm's unpublished
# head to refs/archive/wavemill/<arm>), which the physical guard answers by
# retaining the arm and discarding its cleanup decision. Every other push,
# the primary's branch and tend's merge included, is untouched.
ARCHIVE_PUSH_HOOK="$FAKE_GH_ORIGIN/hooks/update"
origin_refuse_archive_push() {
  printf '%s\n' '#!/usr/bin/env bash' \
    'case "$1" in refs/archive/wavemill/*) echo "journey: archive push refused" >&2; exit 1 ;; esac' \
    'exit 0' > "$ARCHIVE_PUSH_HOOK"
  chmod +x "$ARCHIVE_PUSH_HOOK"
}
origin_accept_archive_push() { rm -f "$ARCHIVE_PUSH_HOOK"; }
archive_push_refused_count() {
  mill_log_count "$CHALLENGER aborted challenge cleanup deferred by physical step (archive_push_failed"
}
archive_push_refused_more_than() { (( $(archive_push_refused_count) > $1 )); }
challenger_complete_count() { mill_log_count "$CHALLENGER: Complete (aborted challenge cleanup)"; }
primary_row_present() { jq -e --arg p "$ISSUE" '.tasks[$p] != null' "$STATE_FILE" >/dev/null 2>&1; }
# Reaped: the row is gone and cleanup logged its last line (the same settle
# rule as challenger_reaped below). "$ISSUE: " does not match the challenger.
primary_row_absent() { ! primary_row_present; }
primary_reaped() {
  primary_row_absent && [[ "$(mill_log_count "$ISSUE: Complete (")" -ge 1 ]]
}
# The mill's own shell lookup, asked the way the terminal reconciler, startup
# preflight and the closed-PR dispatch ask it, against the state the real
# reap just left behind. The arm in this journey has no PR of its own, so its
# cleanup reads the sibling through the TypeScript decider; these two calls
# put the shell callers' answer on the same reaped state.
mill_sibling_query() {
  BASE_BRANCH="$JOURNEY_INTEGRATION_BRANCH" API_TIMEOUT=10 bash -c '
    source "$1/shared/lib/wavemill-common.sh"
    "$2" "$3"' _ "$JOURNEY_INSTALL_DIR" "$1" "$CHALLENGER" 2>/dev/null
}
# First line number of a mill log entry, for ordering two events.
mill_log_line() {
  sed 's/\x1b\[[0-9;]*[A-Za-z]//g' "$JOURNEY_TMP/logs/status.log" 2>/dev/null | grep -n "$1" | head -1 | cut -d: -f1
}

# Budgets are monitor ticks (passes), not seconds.
journey_wait_until "$ISSUE" 5  "task launched into planning"          phase_is planning
journey_wait_until "$ISSUE" 10 "challenger forked after the plan"     challenger_launched
journey_wait_until "$ISSUE" 15 "dirty-handoff relaunched the coder"   dirty_handoff_relaunched
journey_wait_until "$ISSUE" 15 "dirty-handoff exhausted on the challenger" dirty_handoff_exhausted
# The exhaustion log line prints before mark_task_aborted_for_cleanup persists
# the retention stamp, so settle on the write itself before asserting its shape.
journey_wait_until "$ISSUE" 5  "challenger lifecycle.retention is persisted" challenger_retention_stamped
journey_wait_until "$ISSUE" 5  "challenger worktree survives escalation pass" challenger_worktree_exists

echo ""
echo "assertions:"
journey_assert "exactly one coding-dirty-handoff relaunch (ceiling 1, keyed on head)" \
  test "$(mill_log_count "coding-dirty-handoff relaunch (agent exited")" = "1"
journey_assert "exactly one dirty-handoff exhaustion (challenger quarantined, primary released)" \
  test "$(challenger_quarantined_count)" = "1"
# HOK-3454: this is the exact invalid-pair precondition HOK-3424_c shadow-
# logged -- a terminal workflowOutcome paired with a resourceDisposition that
# requires retention. The writer must stamp it, not just claim terminality.
journey_assert "challenger lifecycle.workflowOutcome = aborted" \
  test "$(challenger_lifecycle_field .workflowOutcome)" = "aborted"
journey_assert "challenger lifecycle.resourceDisposition downgraded to verification-required" \
  test "$(challenger_lifecycle_field .resourceDisposition)" = "verification-required"
journey_assert "challenger lifecycle.retention.reason is stamped" \
  test -n "$(challenger_lifecycle_field .retention.reason)"
journey_assert "challenger lifecycle.retention.actor = mark_task_aborted_for_cleanup" \
  test "$(challenger_lifecycle_field .retention.actor)" = "mark_task_aborted_for_cleanup"
journey_assert "challenger worktree remains registered for later cleanup" challenger_worktree_exists
journey_assert "cleanup did not reap the arm in its escalation pass" \
  test "$(mill_log_count "Complete (aborted challenge cleanup)")" = "0"
journey_assert "the task-record write guard logged no schema violations" \
  bash -c '[[ ! -f "$1/state-schema-violations.jsonl" ]] || [[ ! -s "$1/state-schema-violations.jsonl" ]]' _ "$STATE_DIR"
journey_assert "the primary's own row is untouched by the sibling's quarantine" \
  test "$(field "$ISSUE" status)" != "aborted"

# -- Later pass: archive-and-reap decision, executed ------------------------
# The dirt is archived before anything is released, and the arm is still held
# afterwards: its branch carries commits that were never pushed and the
# sibling has not merged, so the physical guard retains it.
# The archive is produced by a tracked cleanup-decision job; it lands about
# two passes after exhaustion. The wait was once widened to 30 to absorb a CI
# ordering where the primary merged and was reaped first and the sibling-PR
# lookup then read "no PR" (HOK-3537). The lookup now reads terminal history,
# so the original bound holds.
journey_wait_until "$ISSUE" 10 "later pass archived the challenger's residue" challenger_residue_archived
journey_wait_until "$ISSUE" 5  "the physical guard retained the unpublished arm" challenger_retained_after_archive
RESIDUE_ARCHIVE="$(challenger_residue_archive)"
CHALLENGER_WT="$(field "$CHALLENGER" worktree)"
CHALLENGER_HEAD="$(jq -r '.localHead // empty' "$RESIDUE_ARCHIVE/index.json")"
journey_assert "the archive holds the uncommitted coding output" \
  grep -q "^+dirty $CHALLENGER: written after .coding-complete, never committed" "$RESIDUE_ARCHIVE/diff.patch"
journey_assert "the archive bundles the arm's unpublished commits" test -s "$RESIDUE_ARCHIVE/unpublished.bundle"
journey_assert "the archived output was released from the retained worktree" \
  bash -c '[[ -d "$1" && -z "$(git -C "$1" status --porcelain --untracked-files=no)" ]]' _ "$CHALLENGER_WT"
journey_assert "the arm is still registered while its head is unpublished" \
  test "$(field "$CHALLENGER" status)" = "aborted"
journey_assert "nothing was reaped before the sibling merged" \
  test "$(mill_log_count "Complete (aborted challenge cleanup)")" = "0"

# -- Sibling merged and reaped first, then the arm decides (HOK-3537) --------
# Merge order alone does not fix the order of the two cleanups: locally the
# challenger is often reaped while the primary's row still exists, and the
# sibling lookup then never leaves the live row. From here the origin refuses
# the archive push, so the arm cannot be reaped before the primary's row is
# gone, whichever pass each cleanup lands on.
origin_refuse_archive_push
journey_wait_until "$ISSUE" 40 "primary PR merged by tend" journey_pr_merged
journey_wait_until "$ISSUE" 25 "merged primary's task row reaped" primary_reaped
journey_assert "the challenger is still registered when the primary's row is reaped" \
  test -n "$(field "$CHALLENGER" slug)"
journey_assert "the challenger was not reaped before the primary" \
  test "$(challenger_complete_count)" = "0"
journey_assert "the unpublished head is not archived yet" test -z "$(challenger_archive_ref)"
journey_assert "get_challenge_sibling_pr still answers PR #1 after the sibling's row is reaped" \
  test "$(mill_sibling_query get_challenge_sibling_pr || true)" = "1"
journey_assert "check_challenge_sibling_merged still answers merged after the sibling's row is reaped" \
  mill_sibling_query check_challenge_sibling_merged

# A refused archive push is only attempted under abandon authority, and that
# authority comes from a decision that saw the sibling's PR merged. Each
# refusal discards its decision. The first refusal from here may still spend a
# decision taken while the primary's row existed; the second cannot, so its
# decision found the merged sibling without that row.
REFUSED_BEFORE="$(archive_push_refused_count)"
journey_wait_until "$ISSUE" 20 "abandon authority granted with the primary's row gone" \
  archive_push_refused_more_than "$(( REFUSED_BEFORE + 1 ))"
journey_assert "the primary's row stayed reaped while the arm was decided" primary_row_absent
journey_assert "a refused archive push retains the arm" test -n "$(field "$CHALLENGER" slug)"
journey_assert "a refused archive push keeps the worktree" test -d "$CHALLENGER_WT"

# HOK-3538: many retained passes by now, but the arm's residue changed once
# (the first pass released the dirt), so the archives stay at two.
journey_assert "retained passes reuse the residue archive instead of adding one each" \
  test "$(find "$(dirname "$RESIDUE_ARCHIVE")" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')" -le 2

origin_accept_archive_push
journey_wait_until "$ISSUE" 15 "challenger reaped after its reaped sibling" challenger_reaped
journey_assert "the primary's reap is logged before the challenger's" \
  test "$(mill_log_line "$ISSUE: Complete (")" -lt "$(mill_log_line "$CHALLENGER: Complete (aborted challenge cleanup)")"
journey_assert "the unpublished head was archived to refs/archive before the branch was deleted" \
  test "$(challenger_archive_ref)" = "$CHALLENGER_HEAD"
journey_assert "the challenger worktree was removed" test ! -e "$CHALLENGER_WT"
journey_assert "the aborted-arm cleanup is what reaped the challenger" \
  test "$(mill_log_count "$CHALLENGER: Complete (aborted challenge cleanup)")" -ge 1
journey_assert "the residue archive outlives the reaped worktree" \
  grep -q "^+dirty $CHALLENGER: written after .coding-complete, never committed" "$RESIDUE_ARCHIVE/diff.patch"
journey_assert_no_unhandled_fake_calls

journey_finish
