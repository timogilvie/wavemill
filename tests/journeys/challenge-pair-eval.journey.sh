#!/usr/bin/env bash
# Golden journey: a challenge pair runs both arms, the mill evals and compares
# them, the winner merges through tend and the loser is retired.
#
# The mill rolls an implementation-stage challenge for the task (challenge
# rate 1, coder pool narrowed to two Claude models so both arms run on the
# fake agent CLI). The challenger forks from the primary after the shared
# plan, both arms code, review (one PR each) and pass Ready; the mill then runs
# the real per-arm eval (run-eval-hook.ts) and the real blind comparison
# (compare-prs.ts), whose judge edge is the shared fake's seeded-verdict mode
# behind a shim that always picks the scripted winning arm (compare-prs
# randomises the A/B presentation order). With autoMergeWinner on, tend's
# challenge gate releases only the winner's PR.
#
# Protects against:
#   - the pair stalling before eval/compare because the challenger's pairing
#     drifted or one arm's state row was never saved (HOK-2926, HOK-3128);
#   - an eval/compare that never runs or never settles, leaving the merge lane
#     wedged on `pair-unresolved:no-comparison` (HOK-2462, HOK-2963);
#   - raw model-id comparison false-invalidating a valid pair (HOK-3321);
#   - the loser's PR merging, or staying open, or its arm lingering as a stub
#     row that holds a mill slot (HOK-2952, HOK-3125);
#   - the challenger, which never writes Linear (HOK-3113..HOK-3118), moving
#     the issue anyway.
#
# The loser is retired, not reaped: its closed-unmerged PR leaves work with no
# delivery evidence, so cleanup keeps its worktree and a terminal closed row
# (retention retain_closed_unmerged) until the operator abandons it — the same
# "never delete undelivered work" policy operator-abort-mid-coding pins.
#
# HOK-3312 closed the earlier KNOWN GAP: with the primary no longer stuck on a
# retained live-pane after its PR is closed-unmerged, the primary's own
# pr_closed_unmerged terminal reconciliation runs to completion and (because
# the challenger sibling is MERGED) moves the shared Linear issue to Done.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP challenge-pair-eval journey: $reason"
  exit 0
fi

FIXTURE_DIR="$(cd "$(dirname "$0")/fixtures/challenge-pair-eval" && pwd)"
# shellcheck source=../../shared/lib/task-identity.sh
source "$JOURNEY_INSTALL_DIR/shared/lib/task-identity.sh"

ISSUE="JRN-5"
CHALLENGER="$(task_identity_challenger_id "$ISSUE")"
# The arm the scripted judge prefers. The challenger winning is the harder
# path: the primary (the only Linear writer) is the one retired.
WINNER="$CHALLENGER"
LOSER="$ISSUE"
# The two coder models the pair may draw (both resolve to the claude CLI).
POOL_MODELS=(claude-sonnet-4-6 claude-haiku-4-5-20251001)

# Before journey_init: the tmux server (and so every agent pane) inherits the
# environment at init. The arms leave the session telemetry and review
# identity a real Claude run does, so their PR route stamp is complete.
export FAKE_AGENT_SCRIPT_DIR="$FIXTURE_DIR/fake-agent"
journey_init "${JOURNEY_PAIR_NAME:-challenge-pair-eval}"
if [[ "${JOURNEY_INCIDENT_CURRENTNESS:-0}" == 1 ]]; then
  export JOURNEY_INCIDENT_OBSERVED="$JOURNEY_TMP/incident-failure-observed"
fi
if [[ "${JOURNEY_RECOVERY_CONTRACT_REPLAY:-0}" == 1 ]]; then journey_set_approval_budget 2; fi
if [[ "${JOURNEY_EVAL_EXHAUSTION:-0}" == 1 ]]; then JOURNEY_EXPECT_ATTENTION=1; fi
fakes_linear_add_issue "$ISSUE" "Challenge pair journey change" Todo

# Challenge on: every task rolls an implementation-stage pair, the winner
# auto-merges. Every other coder in the registry is excluded so the pair is
# drawn from POOL_MODELS (computed, so a registry change cannot widen it).
exclusions="$(cd "$JOURNEY_INSTALL_DIR" && node --import tsx -e '
  const { listEffectiveModelsForStage } = await import("./shared/lib/effective-models.ts");
  const keep = new Set(process.argv.slice(1));
  const out = [...new Set([
    ...listEffectiveModelsForStage("coding").models,
    ...listEffectiveModelsForStage("planning").models,
  ])]
    .filter((m) => !keep.has(m))
    .map((model) => ({ model, reason: "challenge-pair journey: keep the pair on the fake claude CLI" }));
  console.log(JSON.stringify(out));
' "${POOL_MODELS[@]}")"
# The eval judge is pinned to a Claude model (served by the judge shim): the
# built-in default judge runs on the codex CLI, which has no shared fake and
# would reach the real network.
journey_write_config "$(jq -cn --argjson ex "$exclusions" --arg stage "${JOURNEY_PAIR_STAGE:-implementation}" '{
  challenge: {enabled: true, rate: 1, stageWeights: {($stage): 1}, autoMergeWinner: true},
  modelExclusions: $ex,
  eval: {judge: {model: "claude-sonnet-5", provider: "anthropic"}}
}')"
unset WAVEMILL_DISABLE_CHALLENGE
printf 'CHALLENGE_AUTO_MERGE=true\n' >> "$MONITOR_ENV"

if [[ "${JOURNEY_EVAL_EXHAUSTION:-0}" == 1 ]]; then printf 'WAVEMILL_EVAL_HARD_FAILURE_MAX_RETRIES=1\n' >> "$MONITOR_ENV"; fi

# The judge shim sits ahead of the shared fake for the monitor's children
# (eval and comparison jobs); agent panes keep the plain fake.
export JOURNEY_WINNER_LINE="implemented $WINNER"
export PATH="$FIXTURE_DIR/bin:$PATH"

# A sourcing variant may run the pair without an eval fault armed
# (JOURNEY_EVAL_NO_FAULT=1), so the state it seeds is the only failure.
if [[ "${JOURNEY_EVAL_NO_FAULT:-0}" != "1" ]]; then
  export JOURNEY_EVAL_FAULT="$JOURNEY_TMP/eval-fault"
  : > "$JOURNEY_EVAL_FAULT"
fi
# HOK-3559: move integration while the primary is still at its plan base.
# The challenger must retain that older fork as its launch base.
advance_integration_before_approval() {
  [[ "$2" == "$ISSUE" ]] || return 0
  fakes_repo_commit "$JOURNEY_INTEGRATION_BRANCH" integration-advance.txt advanced "advance integration during planning"
  git -C "$REPO_DIR" fetch -q origin
  JOURNEY_BEFORE_APPROVAL=""
}
if [[ "${JOURNEY_PAIR_STAGE:-implementation}" == "implementation" ]]; then
  JOURNEY_BEFORE_APPROVAL=advance_integration_before_approval
fi
journey_start_monitor
# Two arms run the whole plan→ready chain, each eval'd, then compared — about
# twice a single-task journey's waits. A sourcing variant may raise this by
# exporting JOURNEY_PAIR_TICK_BUDGET before sourcing this journey (the harness
# already owns JOURNEY_TICK_BUDGET as its "not declared" sentinel, so a sourcing
# variant must not reuse that name).
journey_set_tick_budget "${JOURNEY_PAIR_TICK_BUDGET:-170}"
journey_wait_until "$ISSUE" 5 "backlog offers $ISSUE" journey_backlog_offers "$ISSUE"
journey_command "select 1"

field() { journey_task_field "$1" "$2"; }
phase_is() { [[ "$(field "$ISSUE" phase)" == "$1" ]]; }
arm_pr() { field "$1" pr; }
arm_handoff_state() {
  local fd
  fd="$(journey_feature_dir "$1" 2>/dev/null)" || return 0
  jq -r '.state // empty' "$fd/.ready-tend-handoff.json" 2>/dev/null || true
}
pr_state() { fakes_gh_pr_field "$1" state; }

# The harness only plays tend for $ISSUE's handoff; play it for the
# challenger's too (the winner's lane once the primary is retired).
pair_tick() {
  if [[ "${JOURNEY_INCIDENT_CURRENTNESS:-0}" == 1 ]]; then
    node --import tsx "$JOURNEY_INSTALL_DIR/tests/journeys/fixtures/incident-currentness-step.ts" observe "$REPO_DIR" "$JOURNEY_INCIDENT_OBSERVED"
  fi
  # Plan-stage pairs require a second, arm-local approval. Both replay
  # wrappers exercise that production boundary; the plain plan-stage journey
  # (HOK-3451) also needs the challenger's plan approved so the expanded-route
  # arm can materialise. No approval is injected for the normal
  # implementation-stage journey.
  if [[ "${JOURNEY_RECOVERY_CONTRACT_REPLAY:-0}" == 1 || "${JOURNEY_NATIVE_ARM_EVIDENCE:-0}" == 1 || "${JOURNEY_PAIR_STAGE:-implementation}" == "plan" ]]; then
    journey_operator_tick "$CHALLENGER"
  fi
  if [[ "$(arm_handoff_state "$CHALLENGER")" == "ready-published" \
        && "$(arm_handoff_state "$ISSUE")" != "ready-published" ]]; then
    journey_tend_tick
  fi
  # Sourcing journeys may install a per-tick observer to record intermediate
  # state that is later reaped before final assertions (e.g. the materialised
  # challenge arm state for HOK-3451).
  if declare -F journey_pair_tick_hook >/dev/null 2>&1; then
    journey_pair_tick_hook
  fi
}
challenger_launched() { pair_tick; [[ -n "$(field "$CHALLENGER" slug)" ]]; }
both_prs_open() {
  pair_tick
  local p c
  p="$(arm_pr "$ISSUE")"; c="$(arm_pr "$CHALLENGER")"
  [[ -n "$p" && -n "$c" && "$(pr_state "$p")" == "OPEN" && "$(pr_state "$c")" == "OPEN" ]]
}
comparison_recorded() {
  pair_tick
  [[ -n "$(comparison_winner)" ]]
}
comparison_winner() {
  # compare-prs appends one record per comparison to the evals dir.
  local file="$STATE_DIR/evals/challenge-records.jsonl"
  [[ -f "$file" ]] || return 0
  jq -r 'select((.winner // "") != "") | .winner' "$file" 2>/dev/null | tail -1
}
both_eval_intents_recorded() {
  local file="$STATE_DIR/evals/evals.jsonl"
  [[ -f "$file" ]] || return 1
  jq -se --arg pair "$ISSUE" '
    [.[] | select(.challengePairId == $pair and .challengeIntent.pairId == $pair) | .challengeSide]
    | unique | length == 2
  ' "$file" >/dev/null 2>&1
}
no_missing_intent_rejection() {
  local file="$STATE_DIR/evals/evals.jsonl"
  [[ -f "$file" ]] || return 1
  ! jq -se --arg pair "$ISSUE" '
    any(.[]; .challengePairId == $pair and .challengeDivergenceReason == "missing_challenge_intent")
  ' "$file" >/dev/null 2>&1
}
WINNER_PR=""
winner_merged() { pair_tick; [[ -n "$WINNER_PR" && "$(pr_state "$WINNER_PR")" == "MERGED" ]]; }
# Winner reaped (row and worktree gone), loser retired (terminal closed row),
# slot released.
pair_settled() {
  pair_tick
  [[ -z "$(field "$WINNER" phase)" && ! -d "$WORKTREE_ROOT/$WINNER_SLUG" ]] \
    && [[ "$(field "$LOSER" phase)/$(field "$LOSER" status)" == "closed/closed" ]] \
    && [[ "$(jq -r '.freeSlots // empty' "$STATE_FILE" 2>/dev/null)" == "1" ]]
}
loser_retention() {
  jq -r --arg id "$LOSER" '.tasks[$id].lifecycle | "\(.resourceDisposition // "")/\(.retention.reason // "")"' "$STATE_FILE" 2>/dev/null
}

# Budgets are monitor ticks (passes), not seconds.
journey_wait_until "$ISSUE" 5  "task launched into planning"        phase_is planning
if [[ "${JOURNEY_INCIDENT_CURRENTNESS:-0}" == 1 ]]; then
  node --import tsx "$JOURNEY_INSTALL_DIR/tests/journeys/fixtures/incident-currentness-step.ts" init "$REPO_DIR" "$JOURNEY_INCIDENT_OBSERVED"
fi
journey_wait_until "$ISSUE" 10 "challenger forked after the plan"   challenger_launched
PRIMARY_SLUG="$(field "$ISSUE" slug)"
CHALLENGER_SLUG="$(field "$CHALLENGER" slug)"
if [[ "${JOURNEY_PAIR_STAGE:-implementation}" == "implementation" ]]; then
  fork_commit="$(jq -r --arg id "$ISSUE" '.tasks[$id].challengeArms[0].planForkCommit' "$STATE_FILE")"
  launch_base="$(jq -r --arg id "$CHALLENGER" '.tasks[$id].lifecycle.launchContract.baseSha // empty' "$STATE_FILE")"
  journey_assert "challenger launch base is its plan fork" test "$launch_base" = "$fork_commit"
  journey_assert "integration advanced beyond the fork" test "$launch_base" != "$(git -C "$REPO_DIR" rev-parse "origin/$JOURNEY_INTEGRATION_BRANCH")"
  journey_assert "launch base is an ancestor of challenger HEAD" git -C "$WORKTREE_ROOT/$CHALLENGER_SLUG" merge-base --is-ancestor "$launch_base" HEAD
  mkdir -p "$JOURNEY_TMP/baseline-check"
  journey_assert "review baseline builds from the launch base" node --import tsx "$JOURNEY_INSTALL_DIR/tools/write-review-scope-baseline.ts" --repo-dir "$WORKTREE_ROOT/$CHALLENGER_SLUG" --feature-dir "$JOURNEY_TMP/baseline-check" --since-commit "$launch_base" --since-commit-source launch-base
  journey_assert "baseline records launch-base provenance" jq -e --arg base "$launch_base" ' .sinceCommit == $base and .provenance == "launch-base"' "$JOURNEY_TMP/baseline-check/.review-scope-baseline.json"
fi
journey_wait_until "$ISSUE" 25 "both arms opened a PR"              both_prs_open
if [[ "${JOURNEY_LOST_ABORT:-0}" == 1 ]]; then
  # HOK-3563: retire the challenger with the operator's recorder, then replay
  # the stale-snapshot write that dropped its stamp. The write seam now refuses
  # that write, so the replay runs with the seam's kill switch on.
  CHALLENGER_PR="$(arm_pr "$CHALLENGER")"
  PRIMARY_PR="$(arm_pr "$ISSUE")"
  (cd "$JOURNEY_INSTALL_DIR" && node --import tsx tools/record-arm-termination.ts \
    --issue "$CHALLENGER" --kind cancelled --actor operator --scope single --stage eval \
    --detail "harness fault" --repo-dir "$REPO_DIR" --state-file "$STATE_FILE" \
    --feature-dir "$WORKTREE_ROOT/$CHALLENGER_SLUG/features/$CHALLENGER_SLUG") >/dev/null
  WAVEMILL_SETTLEMENT_GATE_SHADOW=1 bash -c '
    source "$1/shared/lib/wavemill-common.sh"
    state_mutate "$2" "del(.tasks[].challengeAborted)"' _ "$JOURNEY_INSTALL_DIR" "$STATE_FILE" 2>/dev/null
  journey_assert "the retired challenger's row has no abort stamp" test -z "$(field "$CHALLENGER" challengeAborted)"
  primary_merged() { pair_tick; [[ "$(pr_state "$PRIMARY_PR")" == "MERGED" ]]; }
  journey_wait_until "$ISSUE" 60 "green primary merged without a restamp" primary_merged
  journey_assert "the pair resolved from the abort artifact" \
    grep -q "resolved automatically via sibling-challenge-aborted" "$JOURNEY_TMP/logs/status.log"
  journey_assert "the retired challenger did not merge" test "$(pr_state "$CHALLENGER_PR")" != "MERGED"
  journey_assert_no_unhandled_fake_calls
  journey_finish
  exit 0
fi
eval_failure_observed() { pair_tick; grep -q 'challenge eval failed for' "$JOURNEY_TMP/logs/status.log"; }
if [[ "${JOURNEY_EVAL_NO_FAULT:-0}" != "1" ]]; then
  journey_wait_until "$ISSUE" 20 "eval harness fault detected" eval_failure_observed
fi
if [[ "${JOURNEY_EVAL_EXHAUSTION:-0}" == 1 ]]; then
  exhausted() { [[ "$(field "$ISSUE" comparisonState)" == manual_comparison_needed ]]; }
  journey_wait_until "$ISSUE" 30 "repeated harness fault exhausted its existing budget" exhausted
  both_arms_exhausted() {
    grep -q "challenge eval for $ISSUE exhausted" "$JOURNEY_TMP/logs/status.log" &&
      grep -q "challenge eval for $CHALLENGER exhausted" "$JOURNEY_TMP/logs/status.log"
  }
  journey_wait_until "$ISSUE" 15 "both eval arms exhausted their existing budgets" both_arms_exhausted
  attempts_before="$(grep -c 'challenge eval retrying for' "$JOURNEY_TMP/logs/status.log")"
  quiet_until=$(( $(journey_tick) + 5 ))
  quiet_ticks() { (( $(journey_tick) >= quiet_until )); }
  journey_wait_until "$ISSUE" 8 "five quiet escalation ticks" quiet_ticks
  journey_assert "exhaustion has no retry storm" test "$(grep -c 'challenge eval retrying for' "$JOURNEY_TMP/logs/status.log")" = "$attempts_before"
  journey_assert "no model winner was manufactured" test -z "$(comparison_winner)"
  journey_assert "both PRs remain open with work preserved" both_prs_open
  journey_assert "pair requests manual comparison" exhausted
  journey_assert_no_unhandled_fake_calls
  journey_finish
  exit 0
fi
if [[ -n "${JOURNEY_EVAL_FAULT:-}" ]]; then rm -f "$JOURNEY_EVAL_FAULT"; fi
journey_wait_until "$ISSUE" 25 "the mill compared the pair"         comparison_recorded
WINNER_PR="$(arm_pr "$WINNER")"
LOSER_PR="$(arm_pr "$LOSER")"
journey_wait_until "$ISSUE" 15 "winner's PR merged by tend"         winner_merged
WINNER_SLUG="$CHALLENGER_SLUG"
LOSER_SLUG="$PRIMARY_SLUG"
journey_wait_until "$ISSUE" 10 "winner reaped, loser retired"       pair_settled

echo ""
echo "assertions:"
# A sourcing variant that arms no eval fault (JOURNEY_EVAL_NO_FAULT=1) has no
# retry to see; its own wrapper asserts what it did seed.
if [[ "${JOURNEY_EVAL_NO_FAULT:-0}" != "1" ]]; then
  journey_assert "eval harness retried without operator recovery" grep -q 'challenge eval retrying for' "$JOURNEY_TMP/logs/status.log"
fi
journey_assert "the pair was rolled as a challenge (role recorded on both arms)" \
  test "$(grep -c "phase=coding issue=" "$FAKE_AGENT_LOG")" -ge 2
journey_assert "both arms were evaluated before the comparison" \
  bash -c '(( $(grep -c "Challenge eval completed for" "$1") >= 2 ))' _ "$JOURNEY_TMP/logs/status.log"
journey_assert "selection persisted the pair intent" jq -e --arg pair "$ISSUE" ' .schemaVersion == 1 and .pairId == $pair' "$REPO_DIR/.wavemill/challenge-intents/$ISSUE.json"
journey_assert "both arm intents reached their eval records" both_eval_intents_recorded
journey_assert "the pair was not rejected as missing challenge intent" no_missing_intent_rejection
journey_assert "the comparison chose the scripted winner ($WINNER)" \
  test "$(comparison_winner)" = "challenger"
journey_assert "the judge was consulted through the fake (no live LLM)" \
  grep -q "judge picked candidate" "$FAKE_AGENT_LOG"
journey_assert "winner PR #$WINNER_PR merged into $JOURNEY_INTEGRATION_BRANCH" \
  test "$(fakes_gh_pr_field "$WINNER_PR" baseRefName)/$(pr_state "$WINNER_PR")" = "$JOURNEY_INTEGRATION_BRANCH/MERGED"
journey_assert "loser PR #$LOSER_PR closed, not merged" test "$(pr_state "$LOSER_PR")" = "CLOSED"
journey_assert "the winner's change is on $JOURNEY_INTEGRATION_BRANCH" \
  bash -c 'git --git-dir "$1" show "refs/heads/$2:journey-output.txt" | grep -qxF "$3"' \
    _ "$FAKE_GH_ORIGIN" "$JOURNEY_INTEGRATION_BRANCH" "$JOURNEY_WINNER_LINE"
journey_assert "a challenger win reaches Linear Done through the primary's reconciliation (HOK-3312)" \
  test "$(fakes_linear_state_of "$ISSUE")" = "Done"
journey_assert "winner $WINNER reaped: no row, no worktree" \
  bash -c '! jq -e --arg w "$2" ".tasks | has(\$w)" "$1" >/dev/null && [[ ! -d "$3" ]]' _ "$STATE_FILE" "$WINNER" "$WORKTREE_ROOT/$WINNER_SLUG"
journey_assert "loser $LOSER retired: the original row (slug kept), terminal closed, not a stub" \
  test "$(field "$LOSER" slug)/$(field "$LOSER" phase)/$(field "$LOSER" status)" = "$LOSER_SLUG/closed/closed"
journey_assert "loser's undelivered work retained for the operator (retain_closed_unmerged)" \
  test "$(loser_retention)" = "retained/retain_closed_unmerged"
journey_assert "only the loser's row remains (no stub recreated)" \
  test "$(jq -r '.tasks | keys | join(",")' "$STATE_FILE")" = "$LOSER"
journey_assert "slot count back to 0 (freeSlots == MAX_PARALLEL)" \
  test "$(jq -r '.freeSlots // empty' "$STATE_FILE")" = "1"
journey_assert "no .needs-attention at any tick" test "$JOURNEY_SAW_ATTENTION" = "0"
if [[ "${JOURNEY_INCIDENT_CURRENTNESS:-0}" == 1 ]]; then
  for _poll in 1 2 3 4 5 6; do
    journey_assert "resolved eval stays cleared and the failed control stays visible (poll $_poll)" node --import tsx "$JOURNEY_INSTALL_DIR/tests/journeys/fixtures/incident-currentness-step.ts" assert "$REPO_DIR" "$JOURNEY_INCIDENT_OBSERVED"
  done
fi
if [[ "${JOURNEY_RECOVERY_CONTRACT_REPLAY:-0}" == 1 ]]; then
  journey_assert "both approved plans were reused without a third approval" test "$(journey_approval_count)" = 2
  journey_assert "the interrupted challenger replayed its coding contract" grep -q 'HOK-3326 injected coding exit' "$FAKE_AGENT_LOG"
  journey_assert "the interrupted implementation was merged intact" \
    bash -c 'git --git-dir "$1" show "refs/heads/$2:recovery-preserved.txt" | grep -qx "preserved interrupted challenger work"' _ "$FAKE_GH_ORIGIN" "$JOURNEY_INTEGRATION_BRANCH"
  journey_assert "coding recovery did not fall back to planning" bash -c '! grep -q "Retrying coding via planning" "$1"' _ "$JOURNEY_TMP/logs/status.log"
fi
if [[ "${JOURNEY_NATIVE_ARM_EVIDENCE:-0}" == 1 ]]; then
  # HOK-3369: the challenger pretended to be a native OpenRouter arm. Every
  # one of its stage results should still carry direct provider-response
  # evidence after all subsequent monitor/CLI writes (completion, approval,
  # review).
  challenger_stage_result() {
    local stage="$1" field="$2"
    local fd archive_dir
    fd="$(journey_feature_dir "$CHALLENGER" 2>/dev/null)" || true
    # Winners are reaped before assertions run; terminal cleanup archives the
    # stage results under the eval artifact root rather than workflow state.
    archive_dir="$REPO_DIR/.wavemill/evals/artifacts/$CHALLENGER"
    local file="$fd/.${stage}-result.json"
    if [[ ! -f "$file" && -d "$archive_dir" ]]; then
      if [[ -f "$archive_dir/.${stage}-result.json" ]]; then
        file="$archive_dir/.${stage}-result.json"
      elif [[ -f "$archive_dir/${stage}-result.json" ]]; then
        file="$archive_dir/${stage}-result.json"
      else
        file=""
      fi
    fi
    [[ -n "$file" && -f "$file" ]] || { echo ""; return 0; }
    jq -r "$field // empty" "$file" 2>/dev/null || true
  }
  challenger_stage_field_is() {
    local stage="$1" field="$2" expected="$3"
    [[ "$(challenger_stage_result "$stage" "$field")" == "$expected" ]]
  }
  challenger_stage_field_set() {
    local stage="$1" field="$2"
    [[ -n "$(challenger_stage_result "$stage" "$field")" ]]
  }
  for stage in planning coding review; do
    journey_assert "$stage: challenger kept its executedModel after completion" \
      challenger_stage_field_set "$stage" '.executedModel'
    journey_assert "$stage: challenger evidence is direct (not inherited/missing)" \
      challenger_stage_field_is "$stage" '.executionEvidence.status' direct
    journey_assert "$stage: challenger evidence source is provider-response" \
      challenger_stage_field_is "$stage" '.executionEvidence.source' provider-response
    journey_assert "$stage: challenger is model-attribution eligible" \
      challenger_stage_field_is "$stage" '.modelAttributionEligible' true
    journey_assert "$stage: no runtime_fallback reason recorded" \
      challenger_stage_field_is "$stage" '.modelAttributionIneligibleReason' ''
  done
fi
if declare -F journey_post_assertions >/dev/null 2>&1; then
  journey_post_assertions
fi

journey_assert_no_unhandled_fake_calls

journey_finish
