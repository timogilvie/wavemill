#!/usr/bin/env bash
# Wavemill Common Library
# Shared functions used across wavemill-mill.sh and wavemill-expand.sh

# Resolve install assets from this sourced file, never the milled repository.
# `%N` is zsh's source-file counterpart to Bash's BASH_SOURCE[0].
if [[ -n "${ZSH_VERSION:-}" ]]; then
  # shellcheck disable=SC2296 # zsh's documented sourced-file expansion
  common_source="${(%):-%N}"
else
  common_source="${BASH_SOURCE[0]}"
fi
COMMON_LIB_DIR="$(cd "$(dirname "$common_source")" && pwd)"

# HOK-3692: wavemill_tool_path and wavemill_run_tool are defined BEFORE any
# source calls so libraries like task-progress.sh that use the declare -F
# guard pattern see the canonical definitions first.
# shellcheck source=wavemill-run-tool.sh
source "$COMMON_LIB_DIR/wavemill-run-tool.sh"

# Bounded-retry invariant helpers (HOK-2924): every relaunch path counts
# attempts, backs off, terminalizes at a ceiling, and resets on a new head SHA
# through this one module. Sourced here so the mill, monitor, and startup
# runner all inherit the same implementation.
# shellcheck source=bounded-retry.sh
source "$COMMON_LIB_DIR/bounded-retry.sh"
# shellcheck source=file-stat.sh
source "$COMMON_LIB_DIR/file-stat.sh"
# HOK-3360: the one operator-escalation decision. Operator attention
# (.needs-attention) is raised only by escalate_operator_attention, after the
# failure policy escalates (bucket exhaustion, a terminal classification, or a
# named operator-decision). Sourced here so the monitor and its shell tests all
# inherit the single step. New attention writes must go through this helper
# (enforced by tools/check-failure-policy.ts).
# shellcheck source=operator-escalation.sh
source "$COMMON_LIB_DIR/operator-escalation.sh"
# HOK-3101: shared task-progress accessors (wavemill_hook_read,
# task_progress_json, task_progress_cached_json). Sourced here so the monitor,
# reconciler, dashboard, next-done and pane-message delivery all inherit the
# same TTL check and controller/agent classification. New callers must go
# through these helpers instead of reimplementing a private hook TTL check.
# shellcheck source=task-progress.sh
source "$COMMON_LIB_DIR/task-progress.sh"
# HOK-3114: task identity invariant (task ID -> Linear ID, challenger role,
# Linear-writer predicate). Bash twin of shared/lib/task-identity.ts.
# shellcheck source=task-identity.sh
source "$COMMON_LIB_DIR/task-identity.sh"
# HOK-3373: the one run identity + settled-run reads (twin of
# attempt-identity.ts / task-settlement.ts / linear-state-renderer.ts) and the
# one task-worktree resolver (twin of task-worktree-resolver.ts).
# shellcheck source=attempt-identity.sh
source "$COMMON_LIB_DIR/attempt-identity.sh"
# shellcheck source=task-worktree-resolver.sh
source "$COMMON_LIB_DIR/task-worktree-resolver.sh"
if [[ -f "$COMMON_LIB_DIR/effective-task-config.sh" ]]; then
  # shellcheck source=effective-task-config.sh
  source "$COMMON_LIB_DIR/effective-task-config.sh"
fi
# Challenge arms[] state helpers (HOK-2811). A pending review-stage challenger
# lives as a nested arm record on the primary until the fork trigger fires.
# shellcheck source=challenge-arms.sh
source "$COMMON_LIB_DIR/challenge-arms.sh"
# HOK-3293: terminal backend seam. Every interaction with the terminal host
# (tmux today) goes through term_* here; see docs/terminal-backends.md.
# shellcheck source=terminal-backend.sh
source "$COMMON_LIB_DIR/terminal-backend.sh"
# HOK-3359: the one stage-agent teardown (settle, terminate, record). Every
# site that ends a stage agent's tmux window routes through
# stage_agent_teardown instead of a raw kill-window / agent_terminate_in_pane
# call. Enforced by tools/check-stage-teardown.ts.
# shellcheck source=stage-teardown.sh
source "$COMMON_LIB_DIR/stage-teardown.sh"

# HOK-3100: install root resolved from BASH_SOURCE, never inherited. The
# monitor runs from `main` while worker launchers run from worktrees, so
# inheriting from the environment would mix versions; each process must use
# its own install copy. The milled repo (the repo wavemill is operating on)
# is the separate `WAVEMILL_MILLED_REPO_DIR` / `REPO_DIR`.
WAVEMILL_INSTALL_DIR="$(cd "$COMMON_LIB_DIR/../.." && pwd)"
export WAVEMILL_INSTALL_DIR
# shellcheck source=state-lock.sh
source "$COMMON_LIB_DIR/state-lock.sh"
# Generated matcher/filter/discard twin of mill-owned-paths.ts.
source "$COMMON_LIB_DIR/mill-owned-paths.sh"

# The single failure policy (HOK-3176), via shared/lib/failure-policy.ts.
#
# Usage: failure_policy_decide <stage> <failure_kind> <detail> [handoff_reason] [challenge_arm] [budget_kind] [execution_evidence_status] [execution_evidence_model] [launch_refusal_reason] [launch_refusal_certification] [exit_evidence_json]
# Prints one JSON line: {class, failureKind, terminalCode, retryBucket,
# nextAction, rationale}. class is terminal | code-failure | retryable. Always
# returns 0: when the bridge cannot run, the decision is the policy default
# (retryable / native-unclassified) — an unavailable classifier must never
# park a task.
#
# `budget_kind` (HOK-3492) is the recorded `budgetExhausted.kind` from the
# stage envelope. `cost` is the task's one spend limit exhausted, which the
# policy treats as terminal; every other kind keeps its existing retry.
#
# HOK-3531: `execution_evidence_status` / `execution_evidence_model` carry
# the attribution evidence a failing stage may have recorded. When both are
# present the policy attributes the failure to the named model (so a
# `coding-stopped-incomplete` with the voluntary-stop model becomes model-
# attributed reliability signal); absent evidence stays `unattributed` by
# the one HOK-3255 rule.
#
# HOK-3654: `launch_refusal_reason` / `launch_refusal_certification` carry the
# typed (reason, certification) pair from a launch-refusal diagnostic. When
# either is set, the policy classifies the refusal instead of the stage failure,
# routing transient infra faults to `coding-launch-resolver` and deterministic
# model refusals to `coding-launch-refused`.
#
# HOK-3746: `exit_evidence_json` carries typed exit facts (sessionStarted,
# ownTurnEnded) used for kind detection when no explicit kind was set.
failure_policy_decide() {
  local stage="$1" failure_kind="${2:-}" detail="${3:-}" handoff_reason="${4:-}" challenge_arm="${5:-false}" budget_kind="${6:-}"
  local evidence_status="${7:-}" evidence_model="${8:-}"
  local launch_refusal_reason="${9:-}" launch_refusal_cert="${10:-}"
  local exit_evidence_json="${11:-}"
  local -a args=(--stage "$stage" "--detail=$detail")
  [[ -z "$failure_kind" ]] || args+=("--failure-kind=$failure_kind")
  [[ -z "$handoff_reason" ]] || args+=("--handoff-reason=$handoff_reason")
  [[ -z "$budget_kind" ]] || args+=("--budget-kind=$budget_kind")
  [[ "$challenge_arm" != "true" ]] || args+=(--challenge-arm)
  [[ -z "$evidence_status" ]] || args+=("--execution-evidence-status=$evidence_status")
  [[ -z "$evidence_model" ]] || args+=("--execution-evidence-model=$evidence_model")
  [[ -z "$launch_refusal_reason" && -z "$launch_refusal_cert" ]] || {
    args+=("--launch-refusal-reason=$launch_refusal_reason")
    args+=("--launch-refusal-certification=$launch_refusal_cert")
  }
  [[ -z "$exit_evidence_json" ]] || args+=("--exit-evidence-json=$exit_evidence_json")
  local out=""
  out="$(_failure_policy_cli "${args[@]}")" || out=""
  if [[ -n "$out" ]] && jq -e '.class' <<<"$out" >/dev/null 2>&1; then
    printf '%s\n' "$out"
    return 0
  fi
  jq -cn --arg stage "$stage" --arg kind "${failure_kind:-native-unclassified}" \
    '{class:"retryable", failureKind:$kind, terminalCode:null, retryBucket:("stage-failure-" + $stage),
      attribution:"unattributed",
      nextAction:"failure policy unavailable; retrying by default. Inspect the recorded detail if it escalates",
      rationale:"failure-policy bridge unavailable: retry by default (HOK-3176)"}'
}

# The one eval-failure disposition (HOK-3255). Every eval job outcome — the
# challenge-eval poll in wavemill-monitor.sh and the post-merge eval — becomes
# a decision here and nowhere else: the single failure policy classifies the
# job evidence (reason/exit code/excerpt), and the decision JSON carries the
# raw job reason plus attempt=true so callers and operators can audit it.
# Callers branch only on .class / .attribution — never on reason strings.
#
# An eval failure is never attributed to a model: the harness runs the judge,
# not the arm's model, so no execution evidence is passed and `attribution`
# stays `unattributed` (the policy's single rule). Retryable-by-default is
# the HOK-3176 behaviour; `no_result_file`, `timed_out`, `eval_not_persisted`
# and unknown strings all land there.
#
# Usage: eval_failure_disposition <issue> <job_reason> <exit_code> <excerpt> [challenge_arm]
# Prints one JSON line: the classifyFailure decision extended with
# {jobReason, attempt}. Always returns 0: when the bridge cannot run the
# decision is the policy default (retryable / unattributed).
eval_failure_disposition() {
  local issue="$1" job_reason="${2:-}" exit_code="${3:-}" excerpt="${4:-}" challenge_arm="${5:-false}"
  local -a args=(
    --stage eval
    "--job-reason=$job_reason"
    "--job-exit-code=$exit_code"
    "--job-excerpt=$excerpt"
  )
  [[ "$challenge_arm" != "true" ]] || args+=(--challenge-arm)
  local out=""
  out="$(_failure_policy_cli "${args[@]}")" || out=""
  if [[ -n "$out" ]] && jq -e '.class' <<<"$out" >/dev/null 2>&1; then
    jq -c --arg jobReason "$job_reason" '. + {jobReason: $jobReason, attempt: true}' <<<"$out"
    return 0
  fi
  jq -cn --arg jobReason "$job_reason" \
    '{class:"retryable", failureKind:(if ($jobReason | trim) == "" then "native-unclassified" else $jobReason end),
      terminalCode:null, retryBucket:"stage-failure-eval", attribution:"unattributed",
      nextAction:"failure policy unavailable; retrying by default. Inspect the recorded detail if it escalates",
      rationale:"failure-policy bridge unavailable: retry by default (HOK-3176)",
      jobReason:$jobReason, attempt:true}'
  return 0
}

# The one eval-failure decision record (HOK-3452). Every eval-failure path
# settles through eval_failure_disposition and then mark_eval_failed, which
# writes this condition-keyed marker: it records the worktree head at write
# time and the attempt's runId (HOK-3373), and the condition reconciler
# (HOK-3172) expires it on a new head or operator event. Readers go through
# eval_failure_decision_current, which returns the decision only while both
# its head and its runId still describe the current attempt; anything older is
# retryable (the failure policy's default). Never write or read this file
# directly — tools/check-condition-markers.ts enforces it.
EVAL_FAILURE_DECISION_MARKER=".eval-failure-decision.json"

# eval_failure_decision_record <issue> <decision_json> [run_id]
# Writes the eval-failure decision for <issue> as a condition-keyed marker in
# its feature dir. Best-effort: returns 0 and writes nothing when the live
# marker helpers are not loaded (the mill process does not source
# transient-marker.sh), or when the task has no slug/worktree/head (a reaped
# task, whose record_post_reap_eval_outcome audit already captured the
# decision). The runId defaults to the task row's current runId.
eval_failure_decision_record() {
  local issue="$1" decision_json="${2:-}" run_id="${3:-}"
  [[ -n "$issue" && -n "$decision_json" ]] || return 0
  declare -F marker_write >/dev/null 2>&1 || return 0
  declare -F pass_task_field >/dev/null 2>&1 || return 0
  local slug=""
  slug="$(pass_task_field "$issue" slug 2>/dev/null || true)"
  [[ -n "$slug" && -n "${WORKTREE_ROOT:-}" ]] || return 0
  local wt_dir="${WORKTREE_ROOT}/${slug}"
  # Only a registered worktree owns a head; a dead task path records nothing.
  task_worktree_path_status "$wt_dir" >/dev/null 2>&1 || return 0
  local head=""
  # allow-settled-attempt: read-only rev-parse behind the resolver gate (HOK-3452)
  head="$(git -C "$wt_dir" rev-parse HEAD 2>/dev/null || true)"
  [[ -n "$head" ]] || return 0
  [[ -n "$run_id" ]] || run_id="$(task_run_id "$issue" 2>/dev/null || true)"
  local detail_json decision_class decision_kind
  detail_json="$(jq -c --arg runId "$run_id" '. + {runId: $runId}' <<<"$decision_json" 2>/dev/null || true)"
  [[ -n "$detail_json" ]] || return 0
  decision_class="$(jq -r '.class // "retryable"' <<<"$detail_json" 2>/dev/null || echo retryable)"
  decision_kind="$(jq -r '.failureKind // "native-unclassified"' <<<"$detail_json" 2>/dev/null || echo native-unclassified)"
  marker_write "${wt_dir}/features/${slug}/${EVAL_FAILURE_DECISION_MARKER}" \
    --kind eval-failure-decision \
    --head "$head" \
    --expires-on head,operator-event \
    --reason "eval failure ${decision_class}/${decision_kind}" \
    --detail-json "$detail_json" >/dev/null 2>&1 || true
  return 0
}

# eval_failure_decision_current <issue> <state_dir> <wt_dir>
# Prints the recorded eval-failure decision JSON only while its condition
# still holds for the current attempt: a schemaVersion-1 marker whose head
# equals the worktree HEAD and whose detail.runId equals the task's current
# runId. A legacy raw file (no schemaVersion) or any older head/run prints
# nothing, so the caller treats the failure as retryable. Always returns 0.
eval_failure_decision_current() {
  local issue="$1" state_dir="$2" wt_dir="$3"
  [[ -n "$issue" && -n "$state_dir" && -n "$wt_dir" ]] || return 0
  declare -F marker_read >/dev/null 2>&1 || return 0
  declare -F marker_is_stale >/dev/null 2>&1 || return 0
  local path="${state_dir}/${EVAL_FAILURE_DECISION_MARKER}"
  [[ -f "$path" ]] || return 0
  local marker="" head="" stale_rc=0
  marker="$(marker_read "$path" 2>/dev/null || true)"
  [[ -n "$marker" ]] || return 0
  # A dead task path has no current head, so no recorded decision applies.
  task_worktree_path_status "$wt_dir" >/dev/null 2>&1 || return 0
  # allow-settled-attempt: read-only rev-parse behind the resolver gate (HOK-3452)
  head="$(git -C "$wt_dir" rev-parse HEAD 2>/dev/null || true)"
  [[ -n "$head" ]] || return 0
  # 0 = stale, 1 = valid, 2 = legacy; only a valid marker applies.
  marker_is_stale "$path" "$head" || stale_rc=$?
  [[ "$stale_rc" -eq 1 ]] || return 0
  local recorded_run_id current_run_id
  recorded_run_id="$(jq -r '.detail.runId // ""' <<<"$marker" 2>/dev/null || true)"
  current_run_id="$(task_run_id "$issue" 2>/dev/null || true)"
  [[ "$recorded_run_id" == "$current_run_id" ]] || return 0
  jq -c '.detail // empty' <<<"$marker" 2>/dev/null || true
  return 0
}

# mark_eval_failed <issue> [decision_json] [run_id]
# The single eval-failure writer (HOK-3452). For a live row it sets
# `evalFailed` and records the decision through eval_failure_decision_record;
# after a reap it writes nothing to .tasks and records the audit-only
# postReapEval outcome instead (HOK-3125).
mark_eval_failed() {
  local issue="$1" decision_json="${2:-}" run_id="${3:-}"
  if ! task_state_entry_exists "$issue"; then
    record_post_reap_eval_outcome "$issue" failed "$decision_json"
    if declare -F log >/dev/null 2>&1; then
      log "debug" "eval failed for reaped task $issue; not recreating state entry"
    fi
    return 0
  fi
  if ! task_state_mutate_existing "$issue" \
     '.evalFailed = true
      | del(.evalRunning)
      | .updated = (now | todateiso8601)'; then
    if declare -F log_warn >/dev/null 2>&1; then
      log_warn "mark_eval_failed: failed to update $issue"
    fi
  fi
  if [[ -n "$decision_json" ]]; then
    eval_failure_decision_record "$issue" "$decision_json" "$run_id"
  fi
  return 0
}

# Operator hint for a failure kind, from the same policy table.
failure_policy_next_action() {
  _failure_policy_cli --next-action-only "--failure-kind=${1:-}" \
    || printf 'inspect the native provider error, then relaunch the phase\n'
}


# Cheap negative probe for hot paths. Only accept-coding can establish completion.
coding_completion_candidate() {
  # allow-completion-gate: skip the CLI when there is nothing to read
  [[ -f "$1/.coding-complete" ]]
}

# Return 1 for no accepted completion, 2 for an unavailable validator. Only
# settled callers request preservation. Keep the evidence from that same read.
coding_completion_accepted() {
  CODING_COMPLETION_STATUS=absent
  CODING_COMPLETION_JSON=''
  coding_completion_candidate "$1" || return 1
  CODING_COMPLETION_STATUS=unavailable
  CODING_COMPLETION_JSON="$(wavemill_run_tool seam-artifact-cli.ts accept-coding "$@")" || return 2
  CODING_COMPLETION_STATUS="$(jq -r '.status' <<<"$CODING_COMPLETION_JSON")" || return 2
  case "$CODING_COMPLETION_STATUS" in
    accepted) return 0 ;;
    absent|invalid) return 1 ;;
    *) return 2 ;;
  esac
}


# Run tools/failure-policy-cli.ts via the shared fast-strip path.
_failure_policy_cli() {
  wavemill_run_tool failure-policy-cli.ts "$@" 2>/dev/null
}

# ── Stage-head publication seam (HOK-3370) ──────────────────────────────────
# The one path that publishes a task branch's head at a stage exit. Agents
# commit; the mill publishes. Wraps tools/publish-stage-head.ts, which
# verifies the local ref, fast-forwards the remote (never force), appends a
# head-move/v1 row to <state_dir>/.head-moves.jsonl.
#
# Usage: publish_stage_head <wt_dir> <branch> <state_dir> <issue> <stage> <kind> [expected_sha]
#   stage: planning|coding|review|ready|tend
#   kind:  coding|review-fix|remediation|conflict|base-merge|rebase
# Sets:  PUBLISH_STAGE_HEAD_OUTCOME  (pushed|reused|remote-ahead; "" on failure)
#        PUBLISH_STAGE_HEAD_REASON   (typed failure reason; "" on success)
#        PUBLISH_STAGE_HEAD_DETAIL   (human-readable failure message)
#        PUBLISH_STAGE_HEAD_FAILURES (JSON array of failing suite names on
#                                     pre-publish-ci-check-failed; "[]" otherwise)
# Returns the CLI's exit code: 0 success; 10 remote-divergence (conflict-
# shaped, flows to remediation via the failure policy); 11 local ref
# missing/moved; 13 transport failure (retryable); 14 pre-publish CI check
# failed (head not pushed; failures in PUBLISH_STAGE_HEAD_FAILURES); 1 other.
publish_stage_head() {
  local wt_dir="$1" branch="$2" state_dir="$3" issue="$4" stage="$5" kind="$6" expected_sha="${7:-}"
  local out rc=0 extra_args=()
  PUBLISH_STAGE_HEAD_OUTCOME="" PUBLISH_STAGE_HEAD_REASON="" PUBLISH_STAGE_HEAD_DETAIL="" PUBLISH_STAGE_HEAD_FAILURES="[]"
  [[ -n "$expected_sha" ]] && extra_args+=(--expected-sha "$expected_sha")
  out=$(wavemill_run_tool "publish-stage-head.ts" --worktree="$wt_dir" --branch="$branch" \
    --state-dir "$state_dir" --issue "$issue" --stage "$stage" --kind "$kind" \
    "${extra_args[@]}" 2>/dev/null) || rc=$?
  if [[ -n "$out" ]]; then
    out=$(printf '%s\n' "$out" | tail -n 1)
    PUBLISH_STAGE_HEAD_OUTCOME=$(printf '%s' "$out" | jq -r 'if .ok == true then .outcome // empty else empty end' 2>/dev/null || true)
    PUBLISH_STAGE_HEAD_REASON=$(printf '%s' "$out" | jq -r '.reason // empty' 2>/dev/null || true)
    PUBLISH_STAGE_HEAD_DETAIL=$(printf '%s' "$out" | jq -r '.message // empty' 2>/dev/null || true)
    PUBLISH_STAGE_HEAD_FAILURES=$(printf '%s' "$out" | jq -r '.failures // [] | tojson' 2>/dev/null || echo "[]")
  fi
  if (( rc != 0 )) && [[ -z "$PUBLISH_STAGE_HEAD_DETAIL" ]]; then
    PUBLISH_STAGE_HEAD_DETAIL="publish-stage-head failed (rc=$rc) with no JSON output"
  fi
  return $rc
}


# ── Stage-exit settle step (HOK-3602) ────────────────────────────────────────
# Every stage that can commit (coding, review, Ready remediation, conflict
# resolution) calls this AFTER stage_agent_teardown and BEFORE
# publish_stage_head. It reconciles the agent's git state with the last
# published head: rebuilds a diverged amend/squash/rebase as a mill commit,
# archives uncommitted leftovers on give-up/failure/refusal, and signals when
# the agent should be relaunched once to commit staged leftovers.
#
# Usage: settle_stage_exit <wt_dir> <state_dir> <repo_dir> <issue> <slug> \
#          <branch> <base_branch> <stage> <kind> <stage_outcome> <agent_adapter>
#   stage: coding|review|ready|tend
#   kind:  coding|review-fix|remediation|conflict|base-merge|rebase
#   stage_outcome: success|give-up|failure|refusal
#   agent_adapter: claude|codex|native
# Sets:  SETTLE_OUTCOME  (settled|applied|archived|relaunch-agent|conflict|failed)
#        SETTLE_REASON   (typed failure reason; "" on success)
#        SETTLE_SHA      (publishable SHA for settled|applied; "" otherwise)
#        SETTLE_ARCHIVE  (archive path for archived; "" otherwise)
# Returns:  0 settled|applied|archived
#           2 relaunch-agent
#          10 conflict (flows to base-merge path)
#           1 failed
settle_stage_exit() {
  local wt_dir="$1" state_dir="$2" repo_dir="$3" issue="$4" slug="$5" \
        branch="$6" base_branch="$7" stage="$8" kind="$9" \
        stage_outcome="${10}" agent_adapter="${11}"
  local out rc=0
  SETTLE_OUTCOME="" SETTLE_REASON="" SETTLE_SHA="" SETTLE_ARCHIVE="" SETTLE_LEFTOVER_PATHS="[]"
  out=$(wavemill_run_tool "settle-stage-exit.ts" \
    --worktree="$wt_dir" --state-dir="$state_dir" --repo-dir="$repo_dir" \
    --issue="$issue" --slug="$slug" --branch="$branch" \
    --base-branch="$base_branch" --stage="$stage" --kind="$kind" \
    --stage-outcome="$stage_outcome" --agent-adapter="$agent_adapter" \
    2>/dev/null) || rc=$?
  if [[ -n "$out" ]]; then
    out=$(printf '%s\n' "$out" | tail -n 1)
    SETTLE_OUTCOME=$(printf '%s' "$out" | jq -r '.status // empty' 2>/dev/null || true)
    SETTLE_REASON=$(printf '%s' "$out" | jq -r '.detail // empty' 2>/dev/null || true)
    SETTLE_SHA=$(printf '%s' "$out" | jq -r '.publishableSha // empty' 2>/dev/null || true)
    SETTLE_ARCHIVE=$(printf '%s' "$out" | jq -r '.archivePath // empty' 2>/dev/null || true)
    SETTLE_LEFTOVER_PATHS=$(printf '%s' "$out" | jq -c '.leftoverPaths // []' 2>/dev/null || printf '[]')
  fi
  if (( rc != 0 )) && [[ -z "$SETTLE_OUTCOME" ]]; then
    SETTLE_OUTCOME="failed"
    SETTLE_REASON="settle-stage-exit exited $rc with no JSON output"
  fi
  return $rc
}

# HOK-3633: force-archive wrapper — bypasses the retry-bucket check and archives
# leftovers immediately. Called when _coding_leftover_relaunch cannot launch.
# Same positional args as settle_stage_exit (11 args).
settle_stage_exit_force_archive() {
  local wt_dir="$1" state_dir="$2" repo_dir="$3" issue="$4" slug="$5" \
        branch="$6" base_branch="$7" stage="$8" kind="$9" \
        stage_outcome="${10}" agent_adapter="${11}"
  local out rc=0
  out=$(wavemill_run_tool "settle-stage-exit.ts" \
    --worktree="$wt_dir" --state-dir="$state_dir" --repo-dir="$repo_dir" \
    --issue="$issue" --slug="$slug" --branch="$branch" \
    --base-branch="$base_branch" --stage="$stage" --kind="$kind" \
    --stage-outcome="$stage_outcome" --agent-adapter="$agent_adapter" \
    --force-archive-leftovers \
    2>/dev/null) || rc=$?
  return $rc
}

# HOK-3602: map an agent command to the settle-stage-exit adapter enum.
# Returns "codex" when the agent command is or contains "codex", "native" for
# native commands, and "claude" otherwise. The adapter is passed to settle_stage_exit.
_resolve_agent_adapter() {
  local agent_cmd="${1:-}" env_agent="${2:-}"
  if declare -F agent_is_native_cmd >/dev/null 2>&1 && agent_is_native_cmd "$agent_cmd"; then
    printf 'native'
    return
  fi
  if [[ "$agent_cmd" == "codex" || "$env_agent" == "codex" ]]; then
    printf 'codex'
    return
  fi
  printf 'claude'
}

# ── The one task-PR opener (HOK-3463) ───────────────────────────────────────
# At review exit the mill publishes the head and opens the task PR. Agents
# never run `gh pr create`: the review stage result carries the title and
# body, and this seam does the rest with the mill's own credentials. Wraps
# tools/open-task-pr.ts (publishStageHead + the idempotent githubCreatePr).
#
# Usage: open_task_pr <wt_dir> <branch> <base_branch> <state_dir> <issue> [fallback_title]
# Sets:  OPEN_TASK_PR_NUMBER  (PR number; "" on failure)
#        OPEN_TASK_PR_OUTCOME (created|reused; "" on failure)
#        OPEN_TASK_PR_REASON  (typed failure reason; "" on success)
#        OPEN_TASK_PR_DETAIL  (human-readable failure message)
# Returns the CLI's exit code: 0 success; 10 remote-divergence; 11 local ref
# missing; 13 publish or PR open failed (retryable harness fault); 1 other.
open_task_pr() {
  local wt_dir="$1" branch="$2" base_branch="$3" state_dir="$4" issue="$5" fallback_title="${6:-}"
  local out rc=0 extra_args=()
  OPEN_TASK_PR_NUMBER="" OPEN_TASK_PR_OUTCOME="" OPEN_TASK_PR_REASON="" OPEN_TASK_PR_DETAIL=""
  [[ -n "$fallback_title" ]] && extra_args+=(--fallback-title "$fallback_title")
  out=$(wavemill_run_tool "open-task-pr.ts" --worktree="$wt_dir" --branch="$branch" \
    --base "$base_branch" --state-dir "$state_dir" --issue "$issue" \
    "${extra_args[@]}" 2>/dev/null) || rc=$?
  if [[ -n "$out" ]]; then
    out=$(printf '%s\n' "$out" | tail -n 1)
    OPEN_TASK_PR_NUMBER=$(printf '%s' "$out" | jq -r 'if .ok == true then (.number | tostring) else empty end' 2>/dev/null || true)
    OPEN_TASK_PR_OUTCOME=$(printf '%s' "$out" | jq -r 'if .ok == true then .outcome // empty else empty end' 2>/dev/null || true)
    OPEN_TASK_PR_REASON=$(printf '%s' "$out" | jq -r '.reason // empty' 2>/dev/null || true)
    OPEN_TASK_PR_DETAIL=$(printf '%s' "$out" | jq -r '.message // empty' 2>/dev/null || true)
  fi
  if (( rc == 0 )) && [[ -z "$OPEN_TASK_PR_NUMBER" ]]; then
    rc=1
  fi
  if (( rc != 0 )) && [[ -z "$OPEN_TASK_PR_DETAIL" ]]; then
    OPEN_TASK_PR_DETAIL="open-task-pr failed (rc=$rc) with no JSON output"
  fi
  return $rc
}

# ── Head-freshness primitive bridge (HOK-3370) ──────────────────────────────
# Evidence binds to the change, not the head SHA: a base merge or clean
# rebase keeps review evidence fresh; a code-changing commit stales it.
# Wraps tools/change-identity.ts. Results are memoized per
# (worktree, evidence head, current head, base ref) for the life of the
# process, so repeated per-tick calls cost one spawn.
#
# Usage: change_identity_fresh <wt_dir> <evidence_head> <current_head> <base_ref> [evidence_change_id]
# Returns 0 when the evidence is fresh, 1 when stale (or unprovable).
# Sets CHANGE_IDENTITY_REASON to the primitive's reason string.
declare -gA _WAVEMILL_CHANGE_ID_CACHE 2>/dev/null || true
change_identity_fresh() {
  local wt_dir="$1" evidence_head="$2" current_head="$3" base_ref="$4" evidence_change_id="${5:-}"
  CHANGE_IDENTITY_REASON=""
  [[ -z "$evidence_head" || -z "$current_head" ]] && { CHANGE_IDENTITY_REASON="compute-failed"; return 1; }
  # Fast path without a spawn: identical heads are always fresh.
  if [[ "$evidence_head" == "$current_head" ]]; then
    CHANGE_IDENTITY_REASON="same-head"
    return 0
  fi
  local cache_key="${wt_dir}|${evidence_head}|${current_head}|${base_ref}|${evidence_change_id}"
  local cached="${_WAVEMILL_CHANGE_ID_CACHE[$cache_key]:-}"
  if [[ -n "$cached" ]]; then
    CHANGE_IDENTITY_REASON="${cached#*:}"
    [[ "${cached%%:*}" == "fresh" ]] && return 0 || return 1
  fi
  local out rc=0 extra_args=()
  [[ -n "$evidence_change_id" ]] && extra_args+=(--evidence-change-id "$evidence_change_id")
  out=$(wavemill_run_tool "change-identity.ts" --worktree="$wt_dir" --base-ref "$base_ref" \
    --evidence-head "$evidence_head" --current-head "$current_head" "${extra_args[@]}" 2>/dev/null) || rc=$?
  CHANGE_IDENTITY_REASON=$(printf '%s\n' "$out" | tail -n 1 | jq -r '.reason // empty' 2>/dev/null || true)
  if (( rc == 0 )); then
    _WAVEMILL_CHANGE_ID_CACHE[$cache_key]="fresh:${CHANGE_IDENTITY_REASON:-same-change-identity}"
    return 0
  fi
  [[ -z "$CHANGE_IDENTITY_REASON" ]] && CHANGE_IDENTITY_REASON="compute-failed"
  # Memoize only deterministic stale verdicts. Transient reasons (a head not
  # yet fetched, a spawn failure) must recompute next tick, or a one-off
  # failure latches 'stale' for the life of the monitor process.
  case "$CHANGE_IDENTITY_REASON" in
    compute-failed|current-head-unreachable|evidence-head-unreachable) ;;
    *) _WAVEMILL_CHANGE_ID_CACHE[$cache_key]="stale:$CHANGE_IDENTITY_REASON" ;;
  esac
  return 1
}

# HOK-3190: minimal fallback for pass_task_field so standalone callers
# (test harnesses that source just wavemill-common.sh, cleanup CLIs, etc.)
# that end up invoking a monitor function with a `pass_task_field` call
# don't `command not found`. The monitor's own definition (which uses the
# cached pass snapshot) OVERRIDES this one when the monitor is sourced.
#
# The filter is interpolated with the literal field name so existing
# read_state_value test stubs that match on `.tasks[$i].<field>` keep working.
pass_task_field() {
  local issue="$1" field="$2" default="${3:-}"
  if ! declare -F read_state_value >/dev/null 2>&1; then
    printf '%s\n' "$default"
    return 0
  fi
  local filter v
  filter=".tasks[\$i].${field} // empty"
  v="$(read_state_value "$default" --arg i "$issue" "$filter" 2>/dev/null)"
  if [[ -z "$v" ]]; then
    printf '%s\n' "$default"
  else
    printf '%s\n' "$v"
  fi
}

# Same shape for pass_state_root (the loop's rarer caller surface).
pass_state_root() {
  local field="$1" default="${2:-}"
  if ! declare -F read_state_value >/dev/null 2>&1; then
    printf '%s\n' "$default"
    return 0
  fi
  local filter v
  filter=".${field} // empty"
  v="$(read_state_value "$default" "$filter" 2>/dev/null)"
  if [[ -z "$v" ]]; then
    printf '%s\n' "$default"
  else
    printf '%s\n' "$v"
  fi
}


# HOK-3100: fallback logger stubs so standalone CLI tools (such as
# `wavemill cleanup`) that source wavemill-common.sh without the mill or
# monitor environment don't error with `command not found`. mill.sh defines
# the real `log*` *after* sourcing, overriding these stubs. monitor.sh defines
# them *before* sourcing, so the `declare -F ||` keeps the real functions.
# The startup runner defines `startup_log` *after* sourcing; the stubs resolve
# that at call time so startup warnings keep their `WARN:` prefix in the
# shared status log (callers like `_linear_write_warn` dispatched to
# `startup_log` before HOK-3100 only because `log_warn` was not defined at
# all). Stubs write to stderr to match existing inline fallbacks.
declare -F log       >/dev/null 2>&1 || log()       {
  local level="${1:-info}"; shift || true
  if declare -F startup_log >/dev/null 2>&1; then
    startup_log "${level^^}: $*"
  else
    printf '[%s] %s\n' "$level" "$*" >&2
  fi
}
declare -F log_warn  >/dev/null 2>&1 || log_warn()  {
  if declare -F startup_log >/dev/null 2>&1; then
    startup_log "WARN: $*"
  else
    printf '[warn] %s\n' "$*" >&2
  fi
}
declare -F log_error >/dev/null 2>&1 || log_error() {
  if declare -F startup_log >/dev/null 2>&1; then
    startup_log "ERROR: $*"
  else
    printf '[error] %s\n' "$*" >&2
  fi
}

# Default tmux window names for mill mode surfaces.
WAVEMILL_WINDOW_MILL="${WAVEMILL_WINDOW_MILL:-mill}"
WAVEMILL_WINDOW_BACKSTAGE="${WAVEMILL_WINDOW_BACKSTAGE:-backstage}"
WAVEMILL_BACKSTAGE_TEND_PANE_TITLE="${WAVEMILL_BACKSTAGE_TEND_PANE_TITLE:-Wavemill Tend Loop}"
WAVEMILL_BACKSTAGE_JOBS_PANE_TITLE="${WAVEMILL_BACKSTAGE_JOBS_PANE_TITLE:-Wavemill Jobs}"
WAVEMILL_BACKSTAGE_QUEUE_PANE_TITLE="${WAVEMILL_BACKSTAGE_QUEUE_PANE_TITLE:-Wavemill Pending + Queue}"
WAVEMILL_BACKSTAGE_OBSERVER_PANE_TITLE="${WAVEMILL_BACKSTAGE_OBSERVER_PANE_TITLE:-Wavemill Observer}"

# Dashboard footer tips should stay short enough to fit on one line with the
# stable refresh prefix.
declare -a WAVEMILL_USAGE_TIPS=(
  "wavemill expand HOK-1234: build a task packet from Linear"
  "wavemill plan: split large work into scoped issues"
  "wavemill eval: inspect workflow results and export data"
  "wavemill ready 42: check if a PR can merge"
  "wavemill tend --once: run one integration queue pass"
  "wavemill context init --force: refresh subsystem specs"
  "WAVEMILL_DASHBOARD_REFRESH_SECONDS=1..10: tune refresh"
  "Ctrl+B N: jump to the next done task"
  "challenge.autoMergeWinner=true: auto-merge challenge winners"
  "constraints.cleanupAfterMerge=true: clean merged constraints"
)

WAVEMILL_GIT_REMOTE_TIMEOUT_DEFAULT=15
WAVEMILL_GIT_REMOTE_TIMEOUT_MIN=1
WAVEMILL_GIT_REMOTE_TIMEOUT_MAX=600

wavemill_backstage_health_file() {
  local state_dir="${1:-${STATE_DIR:-}}"
  if [[ -n "$state_dir" ]]; then
    printf '%s\n' "$state_dir/backstage-health.json"
    return 0
  fi
  if [[ -n "${REPO_DIR:-}" ]]; then
    printf '%s\n' "$REPO_DIR/.wavemill/backstage-health.json"
    return 0
  fi
  return 1
}

wavemill_build_tend_loop_command() {
  local session_name="${1:?session required}"
  local repo_dir="${2:?repo dir required}"
  local tools_dir="${3:?tools dir required}"
  local issue_name="${4:-integration}"
  local command

  printf -v command 'exec env WAVEMILL_SESSION=%q WAVEMILL_ISSUE=%q node --experimental-strip-types --no-warnings %q --loop --repo-dir %q' \
    "$session_name" "$issue_name" "$tools_dir/tend.ts" "$repo_dir"
  printf '%s\n' "$command"
}

wavemill_capture_tend_pane_output() {
  local pane_id="${1:?pane id required}" session_name="${2:?session required}" repo_dir="${3:?repo dir required}"
  local log_dir log_file pipe_command

  log_dir="$repo_dir/.wavemill/logs"
  log_file="$log_dir/tend-${session_name}.log"
  mkdir -p "$log_dir"
  printf -v pipe_command 'cat >> %q' "$log_file"
  tmux pipe-pane -o -t "$pane_id" "$pipe_command" >/dev/null 2>&1 || true
}

# Build the managed Backstage Observer service command.
#
# Incident-sync safety is deterministic and lives entirely in --incidents-mode;
# the managed launcher never passes --file-linear, so the legacy --dry-run
# guard is not needed here. (HOK-3243: dry-run behaviour is driven by the
# explicit mode flags — not emitted by default — so a generic --dry-run
# cannot silently gate observer work.)
#
# The incident sync mode is selected deterministically here via an explicit
# --incidents-mode flag so that a bare --file-incidents can never silently
# select live:
#   off    → no incident-sync flag at all
#   shadow → --file-incidents --incidents-mode=shadow  (bounded reads, zero mutations)
#   live   → --file-incidents --incidents-mode=live    (only after full validation)
#
# The Linear credential is NEVER placed in the command text. The Observer
# process inherits LINEAR_API_KEY from the launching environment instead (see
# wavemill_observer_ensure_linear_key), so it never appears in pane commands,
# ps output, logs, or health files.
wavemill_build_observer_loop_command() {
  local session_name="${1:?session required}"
  local repo_dir="${2:?repo dir required}"
  local tools_dir="${3:?tools dir required}"
  local interval_seconds="${4:-120}"
  local max_log_lines="${5:-240}"
  local service_mode="${6:-off}"
  local command incident_flags=''

  case "$service_mode" in
    shadow) incident_flags=' --file-incidents --incidents-mode=shadow' ;;
    live)   incident_flags=' --file-incidents --incidents-mode=live' ;;
    off|*)  incident_flags='' ;;
  esac

  printf -v command 'exec env WAVEMILL_SESSION=%q WAVEMILL_BACKSTAGE_OBSERVER_PANE_TITLE=%q WAVEMILL_OBSERVER_SERVICE=1 node --experimental-strip-types --no-warnings %q --loop --compact --repo-dir %q --session %q --interval %q --max-log-lines %q%s' \
    "$session_name" "$WAVEMILL_BACKSTAGE_OBSERVER_PANE_TITLE" "$tools_dir/observer.ts" "$repo_dir" "$session_name" "$interval_seconds" "$max_log_lines" "$incident_flags"
  printf '%s\n' "$command"
}

# Area (width*height) of a tmux pane, or empty when it cannot be read.
wavemill_pane_area() {
  local pane="${1:?pane required}" dims width height
  command -v tmux >/dev/null 2>&1 || return 1
  dims="$(tmux display-message -p -t "$pane" '#{pane_width} #{pane_height}' 2>/dev/null)" || return 1
  read -r width height <<< "$dims"
  [[ "$width" =~ ^[0-9]+$ && "$height" =~ ^[0-9]+$ ]] || return 1
  printf '%s\n' "$(( width * height ))"
}

wavemill_cleanup_run() {
  if command -v execute >/dev/null 2>&1; then
    execute "$@"
  else
    "$@"
  fi
}

# HOK-2891: the shell twin of shared/lib/task-artifact-lookup.ts.
# Writes the resolved absolute path to stdout, returns 0 on hit, 1 on miss.
# Probe order:
#   1. $worktree_dir/features/$slug/$name, bugs/$slug/$name
#   2. $WORKTREE_ROOT/$slug/features/$slug/$name, bugs/$slug/$name
#   3. $REPO_DIR/features/$slug/$name, bugs/$slug/$name
#   4. $REPO_DIR/.wavemill/evals/artifacts/$issue/$name
resolve_task_artifact_path() {
  local issue="$1" slug="$2" name="$3" worktree_dir="${4:-}"
  local repo_dir="${REPO_DIR:-$(pwd)}"
  local worktree_root="${WORKTREE_ROOT:-${repo_dir}/worktrees}"
  local root dir candidate

  if [[ -n "$slug" ]]; then
    local -a roots=()
    [[ -n "$worktree_dir" ]] && roots+=("$worktree_dir")
    roots+=("$worktree_root/$slug" "$repo_dir")
    for root in "${roots[@]}"; do
      for dir in features bugs; do
        candidate="$root/$dir/$slug/$name"
        if [[ -f "$candidate" ]]; then
          printf '%s\n' "$candidate"
          return 0
        fi
      done
    done
  fi

  if [[ -n "$issue" ]]; then
    candidate="$repo_dir/.wavemill/evals/artifacts/$issue/$name"
    if [[ -f "$candidate" ]]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  fi

  return 1
}

# HOK-2891: resolve a stage result file (.{stage}-result.json), live or archived.
resolve_stage_artifact_path() {
  local issue="$1" slug="$2" stage="$3" worktree_dir="${4:-}"
  resolve_task_artifact_path "$issue" "$slug" ".${stage}-result.json" "$worktree_dir"
}

# Read the assignment handed to coding or the Ready remediation agent.
# Use only recorded reviewer input or observed failed checks, never coder output.
stage_remediation_input_identity() {
  local issue="$1" feature_dir="$2" stage="$3" run_id="$4" checks_input="${5:-}"
  local ready_result_file checks wt_dir
  case "$stage" in
    coding)
      [[ -f "$feature_dir/.review-result.json" ]] || return 0
      wavemill_run_tool stage-result-cli.ts remediation-input "$feature_dir" review "$run_id"
      ;;
    ready)
      if [[ -z "$checks_input" ]]; then
        wt_dir="${feature_dir%/features/*}"
        ready_result_file="$(resolve_stage_artifact_path "$issue" "$(basename "$feature_dir")" ready "$wt_dir" 2>/dev/null || true)"
        checks_input="$(jq -c '.artifacts.remediationFailures // []' "$ready_result_file" 2>/dev/null || true)"
      fi
      checks="$(jq -r '.[]? // empty' <<<"$checks_input" 2>/dev/null | LC_ALL=C sort -u)"
      printf '%s\n' "${checks:-unknown-checks}" | shasum -a 256 | awk '{print substr($1,1,16)}'
      ;;
  esac
}

# HOK-3475: one typed inventory and verified copy path for all cleanup callers.
archive_stage_artifacts() {
  local issue="$1" slug="$2"
  local wt_dir="${WORKTREE_ROOT}/${slug}"
  [[ -d "$wt_dir" ]] || return 0
  if ! wavemill_run_tool archive-task-evidence.ts --issue="$issue" --slug="$slug" \
    --repo-dir="$REPO_DIR" --worktree="$wt_dir" >/dev/null; then
    log_warn "  $issue cleanup could not archive stage artifacts; keeping task state"
    return 1
  fi
}


cleanup_remote_task_branch() {
  local issue="$1" task_branch="$2" pr="${3:-}"
  local deletion_allowed="false"
  if [[ "$task_branch" == "main" || "$task_branch" == "master" ]]; then
    log_warn "  Refusing to delete protected branch: $task_branch"
    return 0
  fi
  case "$task_branch" in
    task/*) ;;
    *) log "debug" "$issue: retaining non-task remote branch $task_branch"; return 0 ;;
  esac

  if [[ -n "${STATE_FILE:-}" && -f "$STATE_FILE" ]]; then
    deletion_allowed="$(jq -r --arg issue "$issue" '
      .tasks[$issue].lifecycle.launchContract.remoteBranchDeletionPolicy as $policy
      | if ($policy.allowed == true and (($policy.mode // "") | length > 0)) then "true" else "false" end
    ' "$STATE_FILE" 2>/dev/null || echo "false")"
  fi
  if [[ "$deletion_allowed" != "true" ]]; then
    log "debug" "$issue: retaining remote branch $task_branch (no authoritative lifecycle deletion policy)"
    return 0
  fi

  if [[ -z "$pr" ]]; then
    log "debug" "$issue: retaining remote branch $task_branch (no PR recorded)"
    return 0
  fi

  local state
  state=$(pr_state "$pr")
  if [[ "$state" != "MERGED" ]]; then
    log "debug" "$issue: retaining remote branch $task_branch (PR #$pr state=${state:-unknown}, not merged)"
    return 0
  fi

  local ls_remote_rc
  if _with_timeout "$API_TIMEOUT" git -C "$REPO_DIR" ls-remote --exit-code --heads origin "refs/heads/$task_branch" >/dev/null 2>&1; then
    ls_remote_rc=0
  else
    ls_remote_rc=$?
  fi
  if [[ "$ls_remote_rc" == "2" ]]; then
    log "debug" "$issue: remote branch already absent: $task_branch"
    return 0
  elif [[ "$ls_remote_rc" != "0" ]]; then
    log_warn "  Remote branch cleanup could not verify branch (retained): $task_branch"
    return 1
  fi

  if wavemill_cleanup_run _with_timeout "$API_TIMEOUT" git -C "$REPO_DIR" push origin --delete "$task_branch" >>"${MILL_LOG_FILE:-/dev/null}" 2>&1; then
    log "debug" "Deleted remote branch: $task_branch"
  else
    log_warn "  Remote branch cleanup failed (retained): $task_branch"
    return 1
  fi
}

cleanup_episode_config_value() {
  local jq_expr="$1" fallback="$2"
  if [[ -n "${REPO_DIR:-}" ]] && declare -F wavemill_load_config >/dev/null 2>&1; then
    wavemill_load_config "$REPO_DIR" | jq -r "if ($jq_expr) == null then \"$fallback\" else ($jq_expr) end" 2>/dev/null || printf '%s\n' "$fallback"
  else
    printf '%s\n' "$fallback"
  fi
}

cleanup_episode_enabled() {
  local enabled
  if [[ -n "${WAVEMILL_CLEANUP_EPISODES_ENABLED+x}" ]]; then
    case "$WAVEMILL_CLEANUP_EPISODES_ENABLED" in
      0|false|False|FALSE|no|NO) return 1 ;;
      *) return 0 ;;
    esac
  fi
  enabled="$(cleanup_episode_config_value '.cleanup.episodes.enabled' 'true')"
  [[ "$enabled" != "false" && "$enabled" != "0" ]]
}


cleanup_episode_now_epoch() {
  if [[ -n "${WAVEMILL_TEST_NOW_EPOCH:-}" && "$WAVEMILL_TEST_NOW_EPOCH" =~ ^[0-9]+$ ]]; then
    printf '%s\n' "$WAVEMILL_TEST_NOW_EPOCH"
  else
    date +%s
  fi
}

cleanup_episode_iso_from_epoch() {
  local epoch="$1"
  jq -nr --argjson t "$epoch" '$t | todateiso8601'
}

cleanup_episode_now_iso() {
  cleanup_episode_iso_from_epoch "$(cleanup_episode_now_epoch)"
}

cleanup_episode_sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum | awk '{print $1}'
  else
    shasum -a 256 | awk '{print $1}'
  fi
}

cleanup_episode_fingerprint() {
  jq -S -c . 2>/dev/null | cleanup_episode_sha256
}

cleanup_episode_collect_inputs() {
  local issue="$1" slug="$2" wt_dir="$3" task_branch="$4" base_branch="${5:-${BASE_BRANCH:-main}}" pr="${6:-}" verification_reason="${7:-}"
  local dirty_status="" dirty_status_hash="" worktree_exists="false" local_branch_exists="false"
  local local_head_sha="" base_sha="" remote_tracking_head_sha="" pr_state_value="" pr_head_ref_oid="" pr_base_branch=""
  local worktree_identity=""

  if [[ -n "$wt_dir" && -d "$wt_dir" ]]; then
    worktree_exists="true"
    worktree_identity="$(wavemill_task_worktree_identity "$wt_dir" "$REPO_DIR")"
    if [[ "$worktree_identity" == "valid" ]]; then
      dirty_status="$(wavemill_worktree_dirty_status "$wt_dir" 2>/dev/null || printf '__wavemill_status_failed__')"
    else
      dirty_status="orphan:${worktree_identity}:$(wavemill_orphan_dir_scan "$wt_dir" 2>/dev/null || printf '__wavemill_orphan_scan_failed__')"
    fi
    dirty_status_hash="$(printf '%s' "$dirty_status" | cleanup_episode_sha256)"
  fi
  if [[ -n "${REPO_DIR:-}" && -n "$task_branch" ]] && git -C "$REPO_DIR" show-ref --verify --quiet "refs/heads/$task_branch" 2>/dev/null; then
    local_branch_exists="true"
    local_head_sha="$(git -C "$REPO_DIR" rev-parse --verify "${task_branch}^{commit}" 2>/dev/null || true)"
  fi
  if [[ -n "${REPO_DIR:-}" && -n "$base_branch" ]]; then
    base_sha="$(git -C "$REPO_DIR" rev-parse --verify "refs/remotes/origin/${base_branch}^{commit}" 2>/dev/null || true)"
  fi
  if [[ -n "${REPO_DIR:-}" && -n "$task_branch" ]]; then
    remote_tracking_head_sha="$(git -C "$REPO_DIR" rev-parse --verify "refs/remotes/origin/${task_branch}^{commit}" 2>/dev/null || true)"
  fi
  if [[ -n "$pr" && -n "${STATE_FILE:-}" && -f "${STATE_FILE:-}" ]]; then
    pr_state_value="$(jq -r --arg issue "$issue" '.tasks[$issue].lifecycle.deliveryEvidence.prState // empty' "$STATE_FILE" 2>/dev/null || true)"
    pr_head_ref_oid="$(jq -r --arg issue "$issue" '.tasks[$issue].lifecycle.deliveryEvidence.prHeadSha // .tasks[$issue].lifecycle.deliveryEvidence.prHeadRefOid // empty' "$STATE_FILE" 2>/dev/null || true)"
    pr_base_branch="$(jq -r --arg issue "$issue" '.tasks[$issue].lifecycle.deliveryEvidence.prBaseBranch // empty' "$STATE_FILE" 2>/dev/null || true)"
  fi

  jq -cn \
    --arg issue "$issue" \
    --arg branch "$task_branch" \
    --arg worktree "$wt_dir" \
    --arg localHeadSha "$local_head_sha" \
    --arg baseBranch "$base_branch" \
    --arg baseSha "$base_sha" \
    --arg remoteTrackingHeadSha "$remote_tracking_head_sha" \
    --arg dirtyStatusHash "$dirty_status_hash" \
    --arg dirtyStatus "$dirty_status" \
    --arg worktreeIdentity "$worktree_identity" \
    --arg prNumber "$pr" \
    --arg prState "$pr_state_value" \
    --arg prHeadRefOid "$pr_head_ref_oid" \
    --arg prBaseBranch "$pr_base_branch" \
    --arg verificationReason "$verification_reason" \
    --argjson worktreeExists "$([[ "$worktree_exists" == "true" ]] && printf true || printf false)" \
    --argjson localBranchExists "$([[ "$local_branch_exists" == "true" ]] && printf true || printf false)" \
    '{
      issue: $issue,
      branch: $branch,
      worktree: $worktree,
      worktreeExists: $worktreeExists,
      localBranchExists: $localBranchExists,
      localHeadSha: $localHeadSha,
      baseBranch: $baseBranch,
      baseSha: $baseSha,
      remoteTrackingHeadSha: $remoteTrackingHeadSha,
      dirtyStatusHash: $dirtyStatusHash,
      dirtyStatus: $dirtyStatus,
      worktreeIdentity: $worktreeIdentity,
      prNumber: $prNumber,
      prState: $prState,
      prHeadRefOid: $prHeadRefOid,
      prBaseBranch: $prBaseBranch,
      verificationReason: $verificationReason
    }'
}

cleanup_episode_candidate_json() {
  local issue="$1" slug="$2" reason="${3:-}" pr="${4:-}"
  local wt_dir task_branch base_branch inputs fingerprint
  if [[ -n "${STATE_FILE:-}" && -f "$STATE_FILE" ]]; then
    wt_dir="$(jq -r --arg issue "$issue" '.tasks[$issue].worktree // empty' "$STATE_FILE" 2>/dev/null || true)"
    task_branch="$(jq -r --arg issue "$issue" '.tasks[$issue].branch // empty' "$STATE_FILE" 2>/dev/null || true)"
  else
    wt_dir=""
    task_branch=""
  fi
  [[ -z "$wt_dir" ]] && wt_dir="${WORKTREE_ROOT}/${slug}"
  [[ -z "$task_branch" ]] && task_branch="task/${slug}"
  base_branch="${BASE_BRANCH:-main}"
  inputs="$(cleanup_episode_collect_inputs "$issue" "$slug" "$wt_dir" "$task_branch" "$base_branch" "$pr" "$reason")"
  fingerprint="$(printf '%s' "$inputs" | cleanup_episode_fingerprint)"
  jq -cn --arg fingerprint "$fingerprint" --argjson inputs "$inputs" '{fingerprint:$fingerprint, fingerprintInputs:$inputs}'
}

cleanup_episode_get() {
  local issue="$1"
  [[ -n "${STATE_FILE:-}" && -f "$STATE_FILE" ]] || return 1
  jq -c --arg issue "$issue" '.tasks[$issue].lifecycle.cleanupEpisode // empty' "$STATE_FILE" 2>/dev/null
}

cleanup_episode_required_action() {
  local failure_class="$1" outcome="$2" branch="$3"
  case "$failure_class:$outcome" in
    expected-preservation:dirty_worktree|expected-preservation:local-work-preserved)
      printf 'Commit, stash, or discard the retained worktree changes, then run wavemill cleanup <issue> --dry-run.'
      ;;
    expected-preservation:*)
      printf 'Push %s to origin or explicitly abandon it, then run wavemill cleanup <issue> --dry-run.' "$branch"
      ;;
    transient:*)
      printf 'Restore remote/GitHub connectivity or credentials; cleanup will retry with backoff.'
      ;;
    operational:*)
      printf 'Inspect local worktree, branch, and tmux cleanup failure, then run wavemill cleanup <issue> --dry-run.'
      ;;
    *)
      printf 'Inspect cleanup evidence with wavemill cleanup <issue> --dry-run; finalize with --execute only after the decision is safe.'
      ;;
  esac
}

cleanup_episode_record_outcome() {
  local issue="$1" disposition="$2" failure_class="$3" last_outcome="$4" candidate_json="$5"
  local required_action="${6:-}" now_epoch now_iso resource_disposition retention_reason branch

  [[ -n "$issue" && -n "$candidate_json" && -n "${STATE_FILE:-}" && -f "$STATE_FILE" ]] || return 1
  now_epoch="$(cleanup_episode_now_epoch)"
  now_iso="$(cleanup_episode_iso_from_epoch "$now_epoch")"
  branch="$(printf '%s' "$candidate_json" | jq -r '.fingerprintInputs.branch // empty' 2>/dev/null || true)"
  [[ -n "$required_action" ]] || required_action="$(cleanup_episode_required_action "$failure_class" "$last_outcome" "$branch")"

  resource_disposition="$disposition"
  retention_reason="$last_outcome"
  case "$disposition" in
    transient)
      # "transient" is never a valid resourceDisposition value; map to the
      # schema-safe equivalent so wm_ensure_terminal_retention can apply.
      resource_disposition="verification-required"
      ;;
    retained)
      resource_disposition="retained"
      ;;
    reaped)
      resource_disposition="reaped"
      retention_reason=""
      ;;
  esac

  state_mutate "$STATE_FILE" \
    "$(task_lifecycle_jq_filter '
      (.tasks[$issue] // {}) as $existing
      | ($existing.lifecycle // {}) as $l
      | ($candidate.fingerprint // "") as $fp
      | ($l.cleanupEpisode // {}) as $prior
      | .tasks[$issue].lifecycle = ($l + {
          schemaVersion: 1,
          workflowOutcome: ($l.workflowOutcome // (if (($existing.status // "") == "merged") then "merged" elif (($existing.status // "") == "aborted") then "aborted" elif (($existing.status // "") == "error") then "error" else "closed" end)),
          resourceDisposition: $resourceDisposition,
          cleanupEpisode: {
            schemaVersion: 1,
            episodeId: ($issue + ":cleanup:" + $fp),
            fingerprint: $fp,
            fingerprintInputs: ($candidate.fingerprintInputs // {}),
            disposition: $disposition,
            failureClass: $failureClass,
            firstAttemptAt: (if (($prior.fingerprint // "") == $fp and (($prior.firstAttemptAt // "") != "")) then $prior.firstAttemptAt else $nowIso end),
            lastAttemptAt: $nowIso,
            requiredOperatorAction: $requiredAction,
            lastOutcome: $lastOutcome,
            updatedAt: $nowIso
          }
        })
      | if $retentionReason != "" then
          .tasks[$issue].lifecycle.retention = {
            reason: $retentionReason,
            policy: (if $disposition == "retained" then "cleanup-episode-retained" else "manual-verification-required" end),
            actor: "cleanup_completed_task",
            timestamp: $nowIso,
            evidence: ($candidate.fingerprintInputs // {})
          }
        else .
        end
      | (.tasks[$issue]) as $task
      | .tasks[$issue].lifecycle |= wm_ensure_terminal_retention("cleanup_episode_record_outcome"; $task)
      | .tasks[$issue].updated = $nowIso
    ')" \
    --arg issue "$issue" \
    --arg disposition "$disposition" \
    --arg failureClass "$failure_class" \
    --arg resourceDisposition "$resource_disposition" \
    --arg retentionReason "$retention_reason" \
    --arg lastOutcome "$last_outcome" \
    --arg requiredAction "$required_action" \
    --arg nowIso "$now_iso" \
    --argjson candidate "$candidate_json" || return 1
}

# Held cleanup verdicts (decider `retain`, preserved local work, a spent retry
# budget) are recorded once in the cleanup-decision marker. Only
# condition-reconciler.sh expires it; while current, nothing re-decides or logs.
# cleanup_hold_dir <issue> <wt_dir>: the directory holding that marker.
cleanup_hold_dir() {
  [[ -n "$2" && -d "$2" ]] && { printf '%s/features/%s\n' "$2" "$(basename "$2")"; return 0; }
  printf '%s/terminal-cleanup/%s\n' "$(dirname "${STATE_FILE:-${REPO_DIR:-.}/.wavemill/workflow-state.json}")" "$1"
}

# cleanup_hold_head <wt_dir>: its head key (the repo's once the worktree is gone).
cleanup_hold_head() {
  local head=""
  [[ -n "$1" && -d "$1" ]] && head="$(git -C "$1" rev-parse HEAD 2>/dev/null || true)"
  [[ -n "$head" ]] || head="$(git -C "${REPO_DIR:-.}" rev-parse HEAD 2>/dev/null || true)"
  printf '%s\n' "${head:-no-head}"
}

# cleanup_hold_current <state_dir> <head>: exit 0 while a held verdict stands.
cleanup_hold_current() {
  local marker="$1/${CLEANUP_DECISION_RESULT_MARKER:-.cleanup-decision.json}"
  declare -F marker_is_stale >/dev/null 2>&1 && [[ -f "$marker" ]] || return 1
  marker_is_stale "$marker" "$2" && return 1
  jq -e '.detail.held == true' "$marker" >/dev/null 2>&1
}

# cleanup_hold_record <state_dir> <issue> <head> <reason> <expires_on> [decision_json]
# The one writer and the one log line of a held verdict.
cleanup_hold_record() {
  local state_dir="$1" issue="$2" head="$3" reason="$4" expires_on="$5" detail="${6:-}"
  local interval="${WAVEMILL_RETAINED_CHECK_INTERVAL_SECONDS:-600}"
  local -a recheck=()
  declare -F marker_write >/dev/null 2>&1 || return 1
  cleanup_hold_current "$state_dir" "$head" && return 0
  [[ "$interval" =~ ^[1-9][0-9]*$ ]] || interval=600
  [[ "$expires_on" == *deadline* ]] && recheck=(--recheck-after-seconds "$interval")
  detail="$(jq -cn --arg reason "$reason" --argjson decision "${detail:-null}" '($decision // {action: "held", reason: $reason}) + {held: true}')"
  marker_write "$state_dir/${CLEANUP_DECISION_RESULT_MARKER:-.cleanup-decision.json}" --kind cleanup-decision \
    --head "$head" --expires-on "$expires_on" "${recheck[@]}" --reason "cleanup held: $reason" --detail-json "$detail" || return 1
  log_warn "  $issue cleanup held (${reason}); keeping task state"
}

# cleanup_decision_mark_spent <state_dir> <issue> <head> <reason>
# The physical step acted on a verdict and retained the task. Replace the
# verdict with a record that carries no action, so it cannot be consumed again
# at the same head, and is due at once: the reconciler expires it next tick.
cleanup_decision_mark_spent() {
  marker_write "$1/${CLEANUP_DECISION_RESULT_MARKER:-.cleanup-decision.json}" --kind cleanup-decision \
    --head "$3" --expires-on "head,operator-event,deadline" --recheck-after-seconds 0 \
    --reason "cleanup verdict spent: $4" --detail-json '{"spent":true}' \
    || log_warn "  $2 could not retire its spent cleanup verdict"
}

terminal_inbox_cleanup_active() {
  [[ "${completion_reason:-}" == "operator terminal inbox cleanup" ]]
}

# A solo task: neither a challenger task id nor recorded pair metadata. Only
# a solo closed task is released by the terminal decision alone; a closed
# challenge-pair arm keeps the losing-arm abandon contract. Fails closed (not
# solo) when the identity helper is unavailable.
cleanup_task_is_solo() {
  local issue="$1"
  [[ -n "$issue" ]] && declare -F task_identity_is_challenger >/dev/null 2>&1 || return 1
  task_identity_is_challenger "$issue" && return 1
  [[ -n "${STATE_FILE:-}" && -f "$STATE_FILE" ]] || return 0
  jq -e --arg issue "$issue" '.tasks[$issue] // {} | ((.challenge == true)
    or ((.challengeRole // .lifecycle.challengeRole // .lifecycle.launchContract.challengeRole // "") != "")
    or ((.challengePairId // "") != "")) | not' "$STATE_FILE" >/dev/null 2>&1
}

cleanup_episode_should_attempt() {
  local issue="$1" slug="$2" reason="${3:-}" pr="${4:-}"
  local wt_dir
  terminal_inbox_cleanup_active && { printf 'attempt\n'; return 0; }
  [[ -n "${STATE_FILE:-}" && -f "$STATE_FILE" ]] || { printf 'attempt\n'; return 0; }
  wt_dir="$(jq -r --arg issue "$issue" '.tasks[$issue].worktree // empty' "$STATE_FILE" 2>/dev/null || true)"
  [[ -n "$wt_dir" ]] || wt_dir="${WORKTREE_ROOT:-}/${slug}"
  cleanup_hold_current "$(cleanup_hold_dir "$issue" "$wt_dir")" "$(cleanup_hold_head "$wt_dir")" \
    && { printf 'skip\n'; return 0; }
  printf 'attempt\n'
}

# Bounded incident-record basename for a task branch (HOK-3208).
#
# Records under .wavemill/incidents/{cleanup-decisions,preserved-branches}/ are
# published atomically via `mktemp ".<name>.XXXXXX"` + `mv`, so the temp
# basename is 8 bytes longer than the record name. Branch names derive from
# issue titles (plus an 11-byte `-challenger` suffix) and can exceed the
# 255-byte per-component limit on APFS/ext4, which made the record unwritable
# and left the arm retained forever.
#
# Short branches keep the legacy "${branch//\//__}.json" name so existing
# records and callers that look them up by exact name are unaffected. Once
# that name exceeds 200 bytes (hard ceiling is 247; the rest is headroom for
# future suffix changes), the branch collapses to "<first-100-bytes>__<sha1:12>.json". The
# name is a pure function of the branch, so idempotent re-writes still land on
# the same file. The full branch is always kept in the JSON body's `branch`
# field, which is what readers (terminal-lifecycle-cert.ts) key on.
#
# Fails closed (non-zero) if no sha1 tool is available rather than emit a
# weakly disambiguated name.
_wavemill_incident_record_name() {
  local branch="$1"
  # Byte semantics for length and substring, independent of the caller's locale.
  local LC_ALL=C
  local safe="${branch//\//__}"
  local legacy="${safe}.json"
  local digest="" prefix

  if (( ${#legacy} <= 200 )); then
    printf '%s\n' "$legacy"
    return 0
  fi

  if command -v sha1sum >/dev/null 2>&1; then
    digest="$(printf '%s' "$branch" | sha1sum | awk '{print substr($1, 1, 12)}')"
  elif command -v shasum >/dev/null 2>&1; then
    digest="$(printf '%s' "$branch" | shasum -a 1 | awk '{print substr($1, 1, 12)}')"
  fi
  [[ "$digest" =~ ^[0-9a-f]{12}$ ]] || return 1

  # A byte cut could split a multibyte character; keep the prefix ASCII-only.
  prefix="${safe:0:100}"
  prefix="${prefix//[^A-Za-z0-9._-]/_}"
  printf '%s__%s.json\n' "$prefix" "$digest"
}

_wavemill_write_preserved_branch_incident() {
  local reason="$1" branch="$2" wt_dir="$3" base_branch="$4" commits_ahead="$5" commit_shas="$6" caller="${7:-cleanup}"
  local base_sha="${8:-}" local_head_sha="${9:-}" remote_head_sha="${10:-}" verification_reason="${11:-}"
  local extras_json="${12:-}" marker_subdir="${13:-preserved-branches}"
  local incident_dir marker_name marker_path tmp_path created_at cleanup_fingerprint=""

  [[ -n "${REPO_DIR:-}" && -n "$branch" ]] || return 1

  [[ -n "$extras_json" ]] || extras_json="{}"
  if ! jq -e . >/dev/null 2>&1 <<<"$extras_json"; then
    extras_json="{}"
  fi

  incident_dir="$REPO_DIR/.wavemill/incidents/$marker_subdir"
  marker_name="$(_wavemill_incident_record_name "$branch")" || return 1
  marker_path="$incident_dir/$marker_name"
  created_at="$(cleanup_episode_now_iso 2>/dev/null || date -u +"%Y-%m-%dT%H:%M:%SZ")"
  if [[ -n "${CLEANUP_EPISODE_CURRENT_FINGERPRINT:-}" ]]; then
    cleanup_fingerprint="$CLEANUP_EPISODE_CURRENT_FINGERPRINT"
  elif [[ -n "${STATE_FILE:-}" && -f "$STATE_FILE" ]]; then
    cleanup_fingerprint="$(jq -r --arg branch "$branch" '
      (.tasks // {}) | to_entries
      | map(select((.value.branch // "") == $branch or ("task/" + (.value.slug // "")) == $branch))
      | .[0].value.lifecycle.cleanupEpisode.fingerprint // empty
    ' "$STATE_FILE" 2>/dev/null || true)"
  fi

  mkdir -p "$incident_dir" 2>/dev/null || return 1
  tmp_path="$(mktemp "$incident_dir/.${marker_name}.XXXXXX")" || return 1
  if jq -cn \
    --arg reason "$reason" \
    --arg branch "$branch" \
    --arg worktree "$wt_dir" \
    --arg baseBranch "$base_branch" \
    --arg commitsAhead "$commits_ahead" \
    --arg commitShas "$commit_shas" \
    --arg createdAt "$created_at" \
    --arg caller "$caller" \
    --arg baseSha "$base_sha" \
    --arg localHeadSha "$local_head_sha" \
    --arg remoteHeadSha "$remote_head_sha" \
    --arg verificationReason "$verification_reason" \
    --arg cleanupFingerprint "$cleanup_fingerprint" \
    --argjson extras "$extras_json" \
    '{
      reason: $reason,
      branch: $branch,
      worktree: $worktree,
      baseBranch: $baseBranch,
      commitsAhead: (if ($commitsAhead | test("^[0-9]+$")) then ($commitsAhead | tonumber) else null end),
      commitShas: ($commitShas | split("\n") | map(select(length > 0))),
      createdAt: $createdAt,
      caller: $caller
    }
    | if $baseSha != "" then . + {baseSha: $baseSha} else . end
    | if $localHeadSha != "" then . + {localHeadSha: $localHeadSha} else . end
    | if $remoteHeadSha != "" then . + {remoteHeadSha: $remoteHeadSha} else . end
    | if $cleanupFingerprint != "" then . + {cleanupFingerprint: $cleanupFingerprint} else . end
    | if $verificationReason != "" then . + {verificationReason: $verificationReason} else . end
    | . + $extras' > "$tmp_path"; then
    if [[ -f "$marker_path" ]] && cmp -s "$tmp_path" "$marker_path"; then
      rm -f "$tmp_path" 2>/dev/null || true
      return 0
    fi
    mv "$tmp_path" "$marker_path"
    return 0
  fi

  rm -f "$tmp_path" 2>/dev/null || true
  return 1
}

# Structured cleanup outcome vocabulary (HOK-2953, HOK-3067). The cleanup helper
# publishes exactly one of these through WAVEMILL_CLEANUP_OUTCOME:
#   safe_ancestor        local head is an ancestor of the effective base
#   safe_exact_remote    remote task branch exists and carries the local head
#   safe_terminal_pr_head terminal merged PR headRefOid equals the local head
#   safe_patch_equivalent_pr merged PR/base contains the same patch IDs
#   safe_content_equivalent_pr merging the branch into the delivered base leaves its tree unchanged
#   safe_abandoned_closed_loser closed losing challenge arm explicitly abandoned
#   safe_abandoned_pr_less_arm PR-less terminal arm explicitly abandoned after
#                        its unpublished head was archived to refs/archive/wavemill/<issue>
#   safe_resources_absent task branch with no local branch and no live worktree:
#                        nothing unpublished remains locally (HOK-3373)
#   safe_noop            skipped: protected or non-task branch
#   shadow_would_delete  deletion authority exists, but branch deletion mode is shadow
#   retain_dirty         worktree dirty or unreadable
#   retain_orphan_dir    worktree not registered or contains unexpected files
#   retain_unpublished   local head not proven on base, remote, or PR head
#   retain_closed_unmerged PR closed without merge and no abandon authority
#   retain_unverifiable  required evidence missing, contradictory, or unfetchable
#   operation_failed     deletion was authorized but removal failed
cleanup_outcome_is_safe() {
  case "${1:-${WAVEMILL_CLEANUP_OUTCOME:-}}" in
    safe_ancestor|safe_exact_remote|safe_terminal_pr_head|safe_patch_equivalent_pr|safe_content_equivalent_pr|safe_abandoned_closed_loser|safe_abandoned_pr_less_arm|safe_noop|shadow_would_delete) return 0 ;;
    *) return 1 ;;
  esac
}

cleanup_outcome_is_retain() {
  case "${1:-${WAVEMILL_CLEANUP_OUTCOME:-}}" in
    retain_dirty|retain_orphan_dir|retain_unpublished|retain_closed_unmerged|retain_unverifiable) return 0 ;;
    *) return 1 ;;
  esac
}

cleanup_outcome_is_failed() {
  [[ "${1:-${WAVEMILL_CLEANUP_OUTCOME:-}}" == "operation_failed" ]]
}

# Scenario-specific operator recovery guidance for a cleanup classification.
_wavemill_cleanup_operator_guidance() {
  local classification="$1" branch="$2" detail="${3:-}"
  case "$classification" in
    retain_dirty)
      printf 'Worktree has uncommitted or unreadable changes; inspect them, then commit, stash, or discard before retrying cleanup.'
      ;;
    retain_orphan_dir)
      printf 'Worktree is not registered or contains files not generated by wavemill: %s; move/inspect them, then re-run cleanup, or delete the directory manually.' "$detail"
      ;;
    retain_unpublished)
      if [[ "$detail" == "changed_after_pr_head" ]]; then
        printf 'Local head of %s moved past the recorded PR head; inspect the extra commits (git log %s) and open a follow-up PR if they matter before deleting.' "$branch" "$branch"
      elif [[ "$detail" == archive_push_failed:* ]]; then
        printf 'Archiving the head of PR-less arm %s to refs/archive/wavemill/<issue> failed (%s); retry once origin is reachable, or push the branch manually before abandoning.' "$branch" "$detail"
      elif [[ "$detail" == "unique_local_patch" ]]; then
        printf 'Local patches on %s are not patch-equivalent to the merged PR/base; inspect or publish the unique commits before retrying cleanup.' "$branch"
      else
        printf 'Branch %s has commits not proven on the base, the remote, or a merged PR; push the branch or explicitly abandon it (wavemill cleanup <issue> --abandon --execute archives the head first). Do not recreate deleted remote branches automatically.' "$branch"
      fi
      ;;
    retain_closed_unmerged)
      printf 'The PR for %s was closed without merging, so this work was never delivered; reopen or recreate the PR, or explicitly abandon the branch.' "$branch"
      ;;
    retain_unverifiable)
      printf 'Delivery evidence for %s could not be fetched or was contradictory (%s); retry once GitHub/origin is reachable and do not delete manually without verified delivery.' "$branch" "${detail:-unknown}"
      ;;
    operation_failed)
      printf 'Deletion was authorized but worktree or branch removal failed; inspect `git worktree list` and remove manually if appropriate.'
      ;;
    *)
      printf ''
      ;;
  esac
}

# Fetch authoritative terminal PR evidence with a bounded gh call (HOK-2953).
# On success populates the WAVEMILL_PR_EVIDENCE_* globals and returns 0. Any
# fetch, parse, or unexpected-state failure clears them and returns 1 so
# callers fail closed to retention.
wavemill_fetch_pr_terminal_evidence() {
  local pr="${1:-}"
  WAVEMILL_PR_EVIDENCE_JSON=""
  WAVEMILL_PR_EVIDENCE_STATE=""
  WAVEMILL_PR_EVIDENCE_MERGED_AT=""
  WAVEMILL_PR_EVIDENCE_HEAD_OID=""
  WAVEMILL_PR_EVIDENCE_HEAD_REF=""
  WAVEMILL_PR_EVIDENCE_BASE_REF=""
  WAVEMILL_PR_EVIDENCE_MERGE_SHA=""
  [[ -n "$pr" ]] || return 1

  local details state
  if ! details=$(_with_timeout "${API_TIMEOUT:-30}" gh pr view "$pr" \
    --json number,state,mergedAt,headRefOid,headRefName,baseRefName,mergeCommit 2>/dev/null); then
    return 1
  fi
  [[ -n "$details" ]] || return 1
  jq -e . >/dev/null 2>&1 <<<"$details" || return 1

  state=$(jq -r '.state // empty' <<<"$details" 2>/dev/null || true)
  case "$state" in
    MERGED|CLOSED|OPEN) ;;
    *) return 1 ;;
  esac

  WAVEMILL_PR_EVIDENCE_JSON="$details"
  WAVEMILL_PR_EVIDENCE_STATE="$state"
  WAVEMILL_PR_EVIDENCE_MERGED_AT=$(jq -r '.mergedAt // empty' <<<"$details" 2>/dev/null || true)
  WAVEMILL_PR_EVIDENCE_HEAD_OID=$(jq -r '.headRefOid // empty' <<<"$details" 2>/dev/null || true)
  WAVEMILL_PR_EVIDENCE_HEAD_REF=$(jq -r '.headRefName // empty' <<<"$details" 2>/dev/null || true)
  WAVEMILL_PR_EVIDENCE_BASE_REF=$(jq -r '.baseRefName // empty' <<<"$details" 2>/dev/null || true)
  WAVEMILL_PR_EVIDENCE_MERGE_SHA=$(jq -r '.mergeCommit.oid // empty' <<<"$details" 2>/dev/null || true)
  return 0
}

# Persist the fetched PR terminal evidence into the durable task lifecycle
# state so the deletion authority used by cleanup survives auditing.
wavemill_record_pr_delivery_evidence() {
  local issue="${1:-}" pr="${2:-}"
  [[ -n "$issue" && -n "$pr" && -n "${STATE_FILE:-}" && -f "${STATE_FILE:-}" ]] || return 0
  declare -F state_mutate >/dev/null 2>&1 || return 0
  state_mutate "$STATE_FILE" '
    if .tasks[$issue] == null then . else
      .tasks[$issue].lifecycle.deliveryEvidence = ((.tasks[$issue].lifecycle.deliveryEvidence // {}) + ({
        prNumber: $pr,
        prState: $state,
        prBaseBranch: $baseRef,
        prHeadSha: $headOid,
        mergeSha: $mergeSha,
        prMergedAt: $mergedAt
      } | with_entries(select(.value != ""))))
      | .tasks[$issue].updated = (now | todateiso8601)
    end' \
    --arg issue "$issue" --arg pr "$pr" \
    --arg state "${WAVEMILL_PR_EVIDENCE_STATE:-}" \
    --arg baseRef "${WAVEMILL_PR_EVIDENCE_BASE_REF:-}" \
    --arg headOid "${WAVEMILL_PR_EVIDENCE_HEAD_OID:-}" \
    --arg mergeSha "${WAVEMILL_PR_EVIDENCE_MERGE_SHA:-}" \
    --arg mergedAt "${WAVEMILL_PR_EVIDENCE_MERGED_AT:-}" >/dev/null 2>&1 || true
}

# Records the structured evidence for one cleanup classification. Reads the
# classification context (task_branch, wt_dir, issue, pr, PR evidence, final
# check state, ...) from the calling scope of
# safe_remove_task_worktree_and_branch via bash dynamic scoping; only that
# function may call it. Arguments: classification, legacy marker reason,
# verification detail, safeToDelete flag, marker subdirectory.
_wavemill_record_cleanup_decision() {
  local classification="$1" legacy_reason="$2" detail="$3" safe_to_delete="$4" marker_subdir="${5:-preserved-branches}"
  local guidance extras
  guidance="$(_wavemill_cleanup_operator_guidance "$classification" "$task_branch" "$detail")"
  extras="$(jq -cn \
    --arg classification "$classification" \
    --arg safeToDelete "$safe_to_delete" \
    --arg issue "${issue:-}" \
    --arg prNumber "${pr:-}" \
    --arg prState "${pr_state_evidence:-}" \
    --arg prMergedAt "${pr_merged_at:-}" \
    --arg prHeadOid "${pr_head_oid:-}" \
    --arg prHeadRefName "${pr_head_ref:-}" \
    --arg prBaseBranch "${pr_base_ref:-}" \
    --arg prLookupStatus "${pr_lookup_status:-}" \
    --arg configuredMergeMethod "${configured_merge_method:-}" \
    --arg remoteBranchExists "${remote_branch_exists:-false}" \
    --arg remoteLookupRc "${remote_lookup_rc:-}" \
    --arg finalHeadSha "${final_head_sha:-}" \
    --arg finalDirtyStatus "${final_dirty:-}" \
    --arg finalCheckPassed "${final_check_passed:-}" \
    --arg patchCherryStatus "${patch_cherry_status:-}" \
    --arg patchUniqueCount "${patch_unique_count:-}" \
    --arg patchEquivalentCount "${patch_equivalent_count:-}" \
    --arg patchTotalCount "${patch_total_count:-}" \
    --arg authority "${cleanup_authority:-}" \
    --arg decisionMode "${cleanup_decision_mode:-}" \
    --arg wouldDelete "${cleanup_decision_would_delete:-}" \
    --arg operatorGuidance "$guidance" \
    '{
      schemaVersion: 2,
      classification: $classification,
      safeToDelete: ($safeToDelete == "true"),
      remoteBranchExists: ($remoteBranchExists == "true")
    }
    | if $issue != "" then . + {issue: $issue} else . end
    | if $prNumber != "" then . + {prNumber: $prNumber} else . end
    | if $prState != "" then . + {prState: $prState} else . end
    | if $prMergedAt != "" then . + {prMergedAt: $prMergedAt} else . end
    | if $prHeadOid != "" then . + {prHeadOid: $prHeadOid} else . end
    | if $prHeadRefName != "" then . + {prHeadRefName: $prHeadRefName} else . end
    | if $prBaseBranch != "" then . + {prBaseBranch: $prBaseBranch} else . end
    | if $prLookupStatus != "" then . + {prLookupStatus: $prLookupStatus} else . end
    | if $configuredMergeMethod != "" then . + {configuredMergeMethod: $configuredMergeMethod} else . end
    | if $remoteLookupRc != "" then . + {remoteLookupRc: $remoteLookupRc} else . end
    | if $finalHeadSha != "" then . + {finalHeadSha: $finalHeadSha} else . end
    | if $finalDirtyStatus != "" then . + {finalDirtyStatus: $finalDirtyStatus} else . end
    | if $finalCheckPassed != "" then . + {finalCheckPassed: ($finalCheckPassed == "true")} else . end
    | if $patchCherryStatus != "" then . + {patchEquivalence: {
        status: $patchCherryStatus,
        uniqueCount: (if ($patchUniqueCount | test("^[0-9]+$")) then ($patchUniqueCount | tonumber) else null end),
        equivalentCount: (if ($patchEquivalentCount | test("^[0-9]+$")) then ($patchEquivalentCount | tonumber) else null end),
        totalCount: (if ($patchTotalCount | test("^[0-9]+$")) then ($patchTotalCount | tonumber) else null end)
      }} else . end
    | if $authority != "" then . + {authority: $authority} else . end
    | if $decisionMode != "" then . + {mode: $decisionMode} else . end
    | if $wouldDelete != "" then . + {wouldDelete: ($wouldDelete == "true")} else . end
    | if $operatorGuidance != "" then . + {operatorGuidance: $operatorGuidance} else . end' 2>/dev/null || printf '{}')"
  _wavemill_write_preserved_branch_incident "$legacy_reason" "$task_branch" "$wt_dir" "$base_branch" \
    "$commits_ahead" "$commit_shas" "$caller" "$base_sha" "$local_head_sha" "$remote_head_sha" \
    "$detail" "$extras" "$marker_subdir"
}

# Validate that a directory is registered as a task worktree with correct identity.
# Returns one of: valid, no_git_metadata, toplevel_mismatch:<resolved>,
# unregistered_worktree, or identity_unverifiable. Only 'valid' authorizes
# git commands against the directory. Resolves symlinks for comparison.
wavemill_task_worktree_identity() {
  local wt_dir="${1:-}" repo_dir="${2:-${REPO_DIR:-}}"
  local toplevel resolved_wt resolved_toplevel repo_worktrees

  [[ -n "$wt_dir" ]] || { printf 'identity_unverifiable'; return 1; }
  [[ -d "$wt_dir" ]] || { printf 'no_git_metadata'; return 1; }
  [[ -L "$wt_dir" ]] && { printf 'identity_unverifiable'; return 1; }

  resolved_wt="$(cd "$wt_dir" && pwd -P 2>/dev/null)" || { printf 'identity_unverifiable'; return 1; }
  # Use resolved_wt (canonical form via pwd -P) for all subsequent comparisons.
  # We cannot require resolved_wt == wt_dir because callers routinely pass paths
  # through symlinks (e.g. /tmp -> /private/tmp on macOS). The real safety check
  # is that git rev-parse --show-toplevel below resolves back to the same
  # canonical path, proving the directory holds its own task-local git metadata.

  if ! toplevel="$(git -C "$wt_dir" rev-parse --show-toplevel 2>/dev/null)"; then
    printf 'no_git_metadata'
    return 1
  fi

  resolved_toplevel="$(cd "$toplevel" && pwd -P 2>/dev/null)" || { printf 'identity_unverifiable'; return 1; }
  if [[ "$resolved_toplevel" != "$resolved_wt" ]]; then
    printf 'toplevel_mismatch:%s' "$resolved_toplevel"
    return 1
  fi

  [[ -n "$repo_dir" ]] || repo_dir="$resolved_toplevel"

  if repo_worktrees="$(git -C "$repo_dir" worktree list --porcelain 2>/dev/null)"; then
    if printf '%s\n' "$repo_worktrees" | while IFS= read -r line; do
      [[ "$line" == worktree\ * ]] || continue
      local wt_path="${line#worktree }"
      [[ -z "$wt_path" ]] && continue
      local resolved_registered_path
      resolved_registered_path="$(cd "$wt_path" 2>/dev/null && pwd -P 2>/dev/null)" || continue
      [[ "$resolved_registered_path" == "$resolved_wt" ]] && exit 0
    done; then
      printf 'valid'
      return 0
    fi
  fi

  if [[ "$resolved_toplevel" == "$resolved_wt" ]]; then
    printf 'valid'
    return 0
  fi

  printf 'unregistered_worktree'
  return 1
}

# Scan an orphan task directory for files unexpected in wavemill-created resources.
# Only declared disposable output is allowed. In particular, a task
# packet or other file under features/ is recoverable work, not cleanup debris.
# Returns 1 if unexpected files found; prints the offending paths (max 20) and total count to stdout.
#
# Dotfiles ARE walked (the previous `-not -path "*/\.*"` exclusion made every
# .git/.claude/.wavemill/.env path invisible, silently allowing unknown dotfiles).
# The walk is recursive and rejects symlinks, including links to paths outside
# the worktree root.
wavemill_orphan_dir_scan() {
  local wt_dir="${1:-}"
  local found_unexpected="false" file_count=0 printed_count=0 file rel_path

  [[ -n "$wt_dir" && -d "$wt_dir" ]] || return 0
  find "$wt_dir" -mindepth 1 -print >/dev/null 2>&1 || return 1

  while IFS= read -r -d '' file; do
    ((file_count+=1))
    [[ "$file" == "$wt_dir" ]] && continue

    local rel_path="${file#${wt_dir}/}"
    [[ -z "$rel_path" ]] && rel_path="$file"

    if [[ ! -L "$file" ]]; then
      if [[ -d "$file" ]]; then
        case "$rel_path" in
          features|features/*|.wavemill) continue ;;
        esac
      elif [[ -f "$file" ]]; then
        case "$(wavemill_mill_owned_disposition "$rel_path" 2>/dev/null || true)" in
          runtime|telemetry) continue ;;
        esac
        wavemill_mill_owned_orphan_safe "$rel_path" && continue
      fi
    fi

    found_unexpected="true"
    if (( printed_count < 20 )); then
      printf '%s\n' "$rel_path"
      ((printed_count+=1))
    fi
  done < <(find "$wt_dir" -mindepth 1 -print0 2>/dev/null)

  if [[ "$found_unexpected" == "true" ]]; then
    printf 'total_unexpected=%d\n' "$file_count"
    return 1
  fi
  return 0
}

# A squash merge changes commit IDs and often patch IDs. A clean three-way
# merge that produces exactly the current base tree proves that this branch
# contributes no remaining file content. Conflicts and missing merge evidence
# are deliberately inconclusive. The PR's merge commit must be on the base.
wavemill_branch_content_matches_base() {
  local base_ref="${1:-}" task_branch="${2:-}" pr_merge_sha="${3:-}"
  local base_tree merged_tree
  [[ -n "$base_ref" && -n "$task_branch" && -n "$pr_merge_sha" ]] || return 1
  git -C "$REPO_DIR" merge-base --is-ancestor "$pr_merge_sha" "$base_ref" 2>/dev/null || return 1
  base_tree="$(git -C "$REPO_DIR" rev-parse --verify "${base_ref}^{tree}" 2>/dev/null)" || return 1
  merged_tree="$(git -C "$REPO_DIR" merge-tree --write-tree "$base_ref" "$task_branch" 2>/dev/null)" || return 1
  [[ "$merged_tree" == "$base_tree" ]]
}

wavemill_orphan_dir_in_bounds() {
  local wt_dir="${1:-}" slug="${2:-}" worktree_root="${WORKTREE_ROOT:-}"
  local resolved_wt resolved_root
  [[ -n "$wt_dir" && -d "$wt_dir" && ! -L "$wt_dir" ]] || return 1
  [[ -n "$worktree_root" && -d "$worktree_root" ]] || return 1
  resolved_wt="$(cd "$wt_dir" && pwd -P 2>/dev/null)" || return 1
  resolved_root="$(cd "$worktree_root" && pwd -P 2>/dev/null)" || return 1
  [[ "$resolved_wt" == "$resolved_root/"* ]] || return 1
  [[ -z "$slug" || "$(basename "$resolved_wt")" == "$slug" ]]
}

# Safely remove an orphan task directory after bounded-path and file-content verification.
# Safety checks (all must pass):
# 1. WORKTREE_ROOT is set and directory exists; wt_dir physically inside it; not a parent.
# 2. All files in directory match wavemill-generated allowlist (via wavemill_orphan_dir_scan).
# 3. Re-verify immediately before `rm -rf` (TOCTOU guard).
# Returns 0 if removal succeeds; 1 if safety checks fail or removal fails.
wavemill_remove_orphan_task_dir() {
  local wt_dir="${1:-}" slug="${2:-}"
  local worktree_root="${WORKTREE_ROOT:-}"
  local resolved_wt resolved_root
  local scan_result scan_rc

  [[ -n "$wt_dir" && -d "$wt_dir" ]] || return 1

  if [[ -z "$worktree_root" || ! -d "$worktree_root" ]]; then
    log_warn "  WORKTREE_ROOT unset or missing; cannot verify bounded path for orphan removal"
    return 1
  fi

  resolved_wt="$(cd "$wt_dir" && pwd -P 2>/dev/null)" || return 1
  resolved_root="$(cd "$worktree_root" && pwd -P 2>/dev/null)" || return 1

  if [[ "$resolved_wt" == "$resolved_root" ]]; then
    log_warn "  Refusing to remove WORKTREE_ROOT itself: $wt_dir"
    return 1
  fi

  if [[ ! "$resolved_wt/" =~ ^"$resolved_root"/ ]]; then
    log_warn "  Worktree $resolved_wt is outside WORKTREE_ROOT $resolved_root; refusing removal"
    return 1
  fi

  if [[ -n "$slug" && "$(basename "$resolved_wt")" != "$slug" ]]; then
    log_warn "  Worktree basename mismatch (expected $slug, got $(basename "$resolved_wt")); refusing removal"
    return 1
  fi
  wavemill_orphan_dir_in_bounds "$wt_dir" "$slug" || return 1

  scan_result="$(wavemill_orphan_dir_scan "$wt_dir")" || {
    log_warn "  Orphan directory contains unexpected files; retained: $wt_dir"
    log_debug "  Unexpected files: $scan_result"
    return 1
  }

  if ! scan_result="$(wavemill_orphan_dir_scan "$wt_dir")" 2>&1; then
    log_warn "  Re-scan before deletion failed; aborting removal"
    return 1
  fi

  if ! wavemill_cleanup_run rm -rf "$wt_dir" 2>&1 | grep -q '.' >/dev/null 2>&1; then
    log "debug" "Removed orphan worktree directory: $wt_dir"
  else
    log_warn "  Failed to remove orphan directory: $wt_dir"
    return 1
  fi

  if [[ -n "${REPO_DIR:-}" && -d "${REPO_DIR:-}" ]]; then
    wavemill_cleanup_run git -C "$REPO_DIR" worktree prune >/dev/null 2>&1 || true
  fi

  return 0
}

# Rollback gate for PR-aware deletion authority (HOK-2953). Disabling it
# skips only the safe_terminal_pr_head authority; every other path is
# unchanged and affected branches fall back to retention with evidence.
wavemill_pr_aware_cleanup_enabled() {
  if [[ -n "${WAVEMILL_PR_AWARE_CLEANUP+x}" ]]; then
    case "${WAVEMILL_PR_AWARE_CLEANUP:-}" in
      0|false|False|FALSE|no|NO|off|OFF) return 1 ;;
      *) return 0 ;;
    esac
  fi
  local enabled
  enabled="$(cleanup_episode_config_value '.cleanup.branchDeletion.enabled' 'true')"
  [[ "$enabled" != "false" && "$enabled" != "0" ]]
}

wavemill_branch_deletion_mode() {
  local enabled
  enabled="$(cleanup_episode_config_value '.cleanup.branchDeletion.enabled' 'true')"
  if [[ "$enabled" == "false" || "$enabled" == "0" ]]; then
    printf 'disabled\n'
  else
    printf 'enforce\n'
  fi
}

# Build canonical cleanup evidence JSON from the destructive cleanup seam's
# in-scope locals (bash dynamic scoping). Publishes WAVEMILL_CLEANUP_EVIDENCE_JSON
# and echoes it. Called by safe_remove_task_worktree_and_branch at each exit and
# by wavemill_classify_task_cleanup after delegating to the destructive path in
# classify-only mode. This is the single canonical evidence shape.
_wavemill_build_cleanup_evidence_json() {
  WAVEMILL_CLEANUP_EVIDENCE_JSON="$(jq -cn \
    --arg worktreeIdentity "${worktree_identity:-}" \
    --arg verifiedTopLevel "${verified_toplevel:-}" \
    --arg orphanReason "${orphan_reason:-}" \
    --arg orphanIndependentPaths "${orphan_independent_paths:-}" \
    --arg localHeadSha "${local_head_sha:-}" \
    --arg remoteHeadSha "${remote_head_sha:-}" \
    --arg prHeadOid "${pr_head_oid:-}" \
    --arg prState "${pr_state_evidence:-}" \
    --arg prMergedAt "${pr_merged_at:-}" \
    --arg mergeSha "${pr_merge_sha:-}" \
    --arg baseSha "${base_sha:-}" \
    --arg dirtyStatus "${dirty_status:-}" \
    --arg changeIdentityReason "${CHANGE_IDENTITY_REASON:-}" \
    '{worktreeIdentity: $worktreeIdentity, verifiedTopLevel: $verifiedTopLevel,
      orphanReason: $orphanReason, orphanIndependentPaths: $orphanIndependentPaths,
      localHeadSha: $localHeadSha, remoteHeadSha: $remoteHeadSha,
      prHeadOid: $prHeadOid, prState: $prState, prMergedAt: $prMergedAt,
      mergeSha: $mergeSha, baseSha: $baseSha, dirtyStatus: $dirtyStatus,
      changeIdentityReason: $changeIdentityReason}')"
}

# Perform read-only classification of a completed task worktree/branch and
# emit structured evidence JSON on stdout (WAVEMILL_CLEANUP_EVIDENCE_JSON).
#
# This read-only classifier reports cleanup facts for Terminal Inbox analysis;
# its internal destruction verdict is not part of the returned evidence. Internally it delegates to
# safe_remove_task_worktree_and_branch with WAVEMILL_CLASSIFY_ONLY=1, which
# suppresses all side effects (recording, warning, PR delivery evidence writes,
# TOCTOU revalidation, worktree/branch removal) while producing the same
# classification. This guarantees the dry-run and destructive paths cannot
# diverge.
#
# Returns 0 on successful classification, 1 on unrecoverable delegation error.
wavemill_classify_task_cleanup() {
  local wt_dir="${1:-}"
  local task_branch="${2:-}"
  local base_branch="${3:-${BASE_BRANCH:-main}}"
  local caller="${4:-classify}"
  local issue="${5:-}"
  local pr="${6:-}"

  WAVEMILL_CLEANUP_EVIDENCE_JSON=""
  WAVEMILL_CLEANUP_OUTCOME=""
  CHANGE_IDENTITY_REASON=""

  WAVEMILL_CLASSIFY_ONLY=1 safe_remove_task_worktree_and_branch \
    "$wt_dir" "$task_branch" "$base_branch" "$caller" "$issue" "$pr" >/dev/null 2>&1 \
    || true

  if [[ -z "$WAVEMILL_CLEANUP_EVIDENCE_JSON" ]]; then
    local worktree_identity="unverifiable"
    _wavemill_build_cleanup_evidence_json
  fi

  printf '%s\n' "$WAVEMILL_CLEANUP_EVIDENCE_JSON"
  return 0
}

# Classify a completed task branch/worktree into a structured cleanup outcome
# (HOK-2953), record the evidence used, and delete only under a safe
# classification that is re-verified immediately before removal. The
# classification is published through WAVEMILL_CLEANUP_OUTCOME; exit codes
# stay 0 (safe/no-op), 10 (retained), 20 (operation failed) for callers.
# Optional issue/pr args unlock the terminal-PR deletion authority; when
# absent they are derived best-effort from durable task state, and derivation
# is never itself deletion proof - only exact PR headRefOid equality is.
# Optional expected-head arg (HOK-3528): a caller that archived the branch
# passes the head its archive recorded. A branch that is no longer at that
# head is retained (local_head_changed) under every authority, abandon
# included, so the head check spans archive -> removal, not only this call.
safe_remove_task_worktree_and_branch() {
  local wt_dir="${1:-}"
  local task_branch="${2:-}"
  local base_branch="${3:-${BASE_BRANCH:-main}}"
  local caller="${4:-cleanup}"
  local issue="${5:-}"
  local pr="${6:-}"
  local expected_head_sha="${7:-}"
  local branch_is_deletable="false"
  local dirty_status=""
  local local_branch_exists="false"
  local remote_branch_exists="false"
  local base_ref=""
  local base_sha=""
  local local_head_sha=""
  local initial_head_sha=""
  local remote_head_sha=""
  local remote_timeout=""
  local remote_ref=""
  local remote_output=""
  local remote_lookup_rc=""
  local fetch_rc=0
  local commits_ahead=""
  local commit_shas=""
  local rev_list_ok="false"
  local merged_to_base="false"
  local merged_to_current_head="false"
  local remote_contains_head="false"
  local preservation_reason="unpushed_commits"
  local verification_reason=""
  local classification=""
  local cleanup_authority=""
  local pr_lookup_status=""
  local pr_state_evidence=""
  local pr_merged_at=""
  local pr_head_oid=""
  local pr_head_ref=""
  local pr_base_ref=""
  local pr_merge_sha=""
  local configured_merge_method=""
  local cleanup_decision_mode=""
  local cleanup_decision_would_delete=""
  local contract_base_branch=""
  local final_head_sha=""
  local final_dirty=""
  local final_check_passed=""
  local patch_cherry_output=""
  local patch_cherry_status=""
  local patch_unique_count=""
  local patch_equivalent_count=""
  local patch_total_count=""
  local abandon_issue="${WAVEMILL_CLEANUP_ABANDON_ISSUE:-}"
  local worktree_identity=""
  local verified_toplevel=""
  local orphan_reason=""
  local orphan_independent_paths=""
  local patch_unique_shas=""
  local patch_equivalent_shas=""
  local patch_published_undelivered_shas=""
  local patch_equivalence_scope=""
  local orphan_cleanup_candidate="false"

  WAVEMILL_CLEANUP_OUTCOME=""

  SAFE_CLEANUP_PRESERVATION_REASON=""
  SAFE_CLEANUP_VERIFICATION_REASON=""

  if [[ "$task_branch" == "main" || "$task_branch" == "master" ]]; then
    [[ "${WAVEMILL_CLASSIFY_ONLY:-0}" != "1" ]] && log_warn "  Refusing to delete protected branch: $task_branch"
    classification="safe_noop"
    WAVEMILL_CLEANUP_OUTCOME="safe_noop"
    _wavemill_build_cleanup_evidence_json
    return 0
  fi

  if [[ -n "$task_branch" ]]; then
    case "$task_branch" in
      task/*) branch_is_deletable="true" ;;
      *) log "debug" "$caller: retaining non-task local branch $task_branch" ;;
    esac
  fi

  if [[ -n "${STATE_FILE:-}" && -f "${STATE_FILE:-}" && -n "$task_branch" ]]; then
    if [[ -z "$issue" ]]; then
      issue="$(jq -r --arg branch "$task_branch" --arg wt "$wt_dir" '
        .tasks | to_entries[]
        | select(((.value.branch // "") == $branch) or (($wt != "") and ((.value.worktree // "") == $wt)))
        | .key' "$STATE_FILE" 2>/dev/null | head -n1 || true)"
    fi
    if [[ -n "$issue" ]]; then
      if [[ -z "$pr" ]]; then
        pr="$(jq -r --arg i "$issue" '.tasks[$i].pr // .tasks[$i].lifecycle.deliveryEvidence.prNumber // empty' "$STATE_FILE" 2>/dev/null || true)"
      fi
      # allow-task-field: legacy baseBranch fallback for pre-lifecycle.launchContract state files
      contract_base_branch="$(jq -r --arg i "$issue" '.tasks[$i].lifecycle.launchContract.baseBranch // .tasks[$i].baseBranch // empty' "$STATE_FILE" 2>/dev/null || true)"
      configured_merge_method="$(jq -r --arg i "$issue" '.tasks[$i].lifecycle.launchContract.mergeMethod // empty' "$STATE_FILE" 2>/dev/null || true)"
      [[ -n "$contract_base_branch" ]] && base_branch="$contract_base_branch"
    fi
  fi

  # Post-decision mode: the TS decider already classified; skip the full
  # classifier and verify only the head the decider recorded.  When the head
  # has changed since the decision (force-push or new commit), hand back to the
  # decider (return 10) so it re-evaluates the new evidence.
  local skip_classification="false"
  if [[ -n "$expected_head_sha" ]] && [[ "${WAVEMILL_CLASSIFY_ONLY:-0}" != "1" ]]; then
    local current_head=""
    if current_head="$(git -C "$REPO_DIR" rev-parse --verify "${task_branch}^{commit}" 2>/dev/null)" \
        && [[ "$current_head" == "$expected_head_sha" ]]; then
      classification="safe_post_decision"
      local_branch_exists="true"
      local_head_sha="$current_head"
      initial_head_sha="$current_head"
      skip_classification="true"
    elif [[ -z "$current_head" && "$branch_is_deletable" == "true" ]] \
        && [[ -z "$wt_dir" || ! -e "$wt_dir" ]]; then
      # HOK-2595: the task's local branch and worktree are already absent —
      # consistent with the decider's safe_resources_absent verdict. Nothing
      # to re-verify against expected_head_sha; accept and let the tail of
      # the function record the outcome and reap the row.
      classification="safe_resources_absent"
      local_branch_exists="false"
      skip_classification="true"
    else
      WAVEMILL_CLEANUP_OUTCOME="retain_unverifiable"
      return 10
    fi
  fi

  if [[ "$skip_classification" == "false" ]]; then

  if [[ -n "$wt_dir" && -d "$wt_dir" ]]; then
    worktree_identity="$(wavemill_task_worktree_identity "$wt_dir" "$REPO_DIR")"
    if [[ "$worktree_identity" != "valid" ]]; then
      orphan_reason="$worktree_identity"
      orphan_independent_paths="$(wavemill_orphan_dir_scan "$wt_dir" 2>/dev/null | head -20 | tr '\n' ' ')"
      if [[ ! -e "$wt_dir/.git" && ! -L "$wt_dir/.git" ]] \
        && wavemill_orphan_dir_in_bounds "$wt_dir" "${task_branch#task/}" \
        && wavemill_orphan_dir_scan "$wt_dir" >/dev/null 2>&1; then
        orphan_cleanup_candidate="true"
      else
        classification="retain_orphan_dir"
        verification_reason="$orphan_reason"
        SAFE_CLEANUP_PRESERVATION_REASON="orphan_worktree"
        SAFE_CLEANUP_VERIFICATION_REASON="$orphan_reason"
        if [[ "${WAVEMILL_CLASSIFY_ONLY:-0}" != "1" ]]; then
          if ! _wavemill_record_cleanup_decision "retain_orphan_dir" "orphan_worktree" "$orphan_reason" "false"; then
            log_warn "  Failed to write preserved-branch incident marker for $task_branch"
          fi
          log_warn "  PRESERVED_ORPHAN_DIR: ${wt_dir} is not a registered task worktree ($orphan_reason); retained (branch=${task_branch}). $(_wavemill_cleanup_operator_guidance retain_orphan_dir "$task_branch" "$orphan_independent_paths")"
        fi
        WAVEMILL_CLEANUP_OUTCOME="retain_orphan_dir"
        _wavemill_build_cleanup_evidence_json
        return 10
      fi
    fi
    if [[ "$orphan_cleanup_candidate" != "true" ]]; then
      verified_toplevel="$(git -C "$wt_dir" rev-parse --show-toplevel 2>/dev/null)" || true

      if ! dirty_status="$(wavemill_worktree_dirty_status "$wt_dir")"; then
        classification="retain_dirty"
        verification_reason="dirty_status_failed"
        SAFE_CLEANUP_PRESERVATION_REASON="dirty_worktree"
        SAFE_CLEANUP_VERIFICATION_REASON="dirty_status_failed"
        if [[ "${WAVEMILL_CLASSIFY_ONLY:-0}" != "1" ]]; then
          if ! _wavemill_record_cleanup_decision "retain_dirty" "dirty_worktree" "worktree_status_unreadable" "false"; then
            log_warn "  Failed to write preserved-branch incident marker for $task_branch"
          fi
          log_warn "  PRESERVED_DIRTY_WORKTREE: ${wt_dir} status could not be inspected; retained (branch=${task_branch}). $(_wavemill_cleanup_operator_guidance retain_dirty "$task_branch")"
        fi
        WAVEMILL_CLEANUP_OUTCOME="retain_dirty"
        _wavemill_build_cleanup_evidence_json
        return 10
      fi
      if [[ -n "$dirty_status" ]]; then
        classification="retain_dirty"
        verification_reason="uncommitted_changes"
        SAFE_CLEANUP_PRESERVATION_REASON="dirty_worktree"
        SAFE_CLEANUP_VERIFICATION_REASON=""
        if [[ "${WAVEMILL_CLASSIFY_ONLY:-0}" != "1" ]]; then
          if ! _wavemill_record_cleanup_decision "retain_dirty" "dirty_worktree" "uncommitted_changes" "false"; then
            log_warn "  Failed to write preserved-branch incident marker for $task_branch"
          fi
          log_warn "  PRESERVED_DIRTY_WORKTREE: ${wt_dir} has uncommitted changes; retained (branch=${task_branch}). $(_wavemill_cleanup_operator_guidance retain_dirty "$task_branch")"
        fi
        WAVEMILL_CLEANUP_OUTCOME="retain_dirty"
        _wavemill_build_cleanup_evidence_json
        return 10
      fi
    fi
  fi

  if [[ "$branch_is_deletable" == "true" ]] \
    && git -C "$REPO_DIR" show-ref --verify --quiet "refs/heads/$task_branch" 2>/dev/null; then
    local_branch_exists="true"

    if ! initial_head_sha="$(git -C "$REPO_DIR" rev-parse --verify "${task_branch}^{commit}" 2>/dev/null)"; then
      verification_reason="local_head_unresolvable"
    else
      local_head_sha="$initial_head_sha"
      if [[ -n "$expected_head_sha" && "$initial_head_sha" != "$expected_head_sha" ]]; then
        verification_reason="local_head_changed"
      fi
    fi

    remote_timeout="$(wavemill_git_remote_timeout_seconds)"
    if [[ -z "$verification_reason" ]]; then
      wavemill_git_remote_with_timeout "$remote_timeout" -C "$REPO_DIR" fetch origin \
        "refs/heads/${base_branch}:refs/remotes/origin/${base_branch}" >/dev/null 2>&1 || fetch_rc=$?
      if (( fetch_rc != 0 )); then
        verification_reason="base_fetch_failed:$fetch_rc"
      fi
    fi

    if [[ -z "$verification_reason" ]]; then
      base_ref="refs/remotes/origin/$base_branch"
      if base_sha="$(git -C "$REPO_DIR" rev-parse --verify "${base_ref}^{commit}" 2>/dev/null)"; then
        :
      else
        base_ref=""
        verification_reason="origin_base_unresolvable"
      fi
    fi

    if [[ -z "$verification_reason" && -n "$base_ref" ]]; then
      if git -C "$REPO_DIR" merge-base --is-ancestor "$task_branch" "$base_ref" 2>/dev/null; then
        merged_to_base="true"
      fi
      if git -C "$REPO_DIR" merge-base --is-ancestor "$task_branch" HEAD 2>/dev/null; then
        merged_to_current_head="true"
      fi
      if commits_ahead="$(git -C "$REPO_DIR" rev-list --count "${base_ref}..${task_branch}" 2>/dev/null)" \
        && [[ "$commits_ahead" =~ ^[0-9]+$ ]]; then
        rev_list_ok="true"
        commit_shas="$(git -C "$REPO_DIR" rev-list "${base_ref}..${task_branch}" 2>/dev/null || true)"
      fi
    fi

    if [[ -z "$verification_reason" && "$rev_list_ok" != "true" ]]; then
      verification_reason="rev_list_failed"
    fi

    if [[ -z "$verification_reason" && "$merged_to_base" != "true" ]] && (( commits_ahead > 0 )); then
      remote_ref="refs/heads/$task_branch"
      remote_lookup_rc=0
      if remote_output="$(wavemill_git_remote_with_timeout "$remote_timeout" -C "$REPO_DIR" ls-remote --heads origin "$remote_ref" 2>/dev/null)"; then
        remote_head_sha="$(printf '%s\n' "$remote_output" | awk '{print $1; exit}')"
        if [[ -z "$remote_head_sha" && "$remote_ref" == refs/heads/* ]]; then
          remote_output="$(wavemill_git_remote_with_timeout "$remote_timeout" -C "$REPO_DIR" ls-remote --heads origin "$task_branch" 2>/dev/null || true)"
          remote_head_sha="$(printf '%s\n' "$remote_output" | awk '{print $1; exit}')"
        fi
        :
      else
        remote_lookup_rc=$?
        verification_reason="remote_head_lookup_failed:$remote_lookup_rc"
      fi

      if [[ -z "$verification_reason" ]]; then
        if [[ -n "$remote_head_sha" ]]; then
          remote_branch_exists="true"
          if [[ "$remote_head_sha" == "$local_head_sha" ]]; then
            remote_contains_head="true"
          else
            fetch_rc=0
            wavemill_git_remote_with_timeout "$remote_timeout" -C "$REPO_DIR" fetch origin \
              "refs/heads/${task_branch}:refs/remotes/origin/${task_branch}" >/dev/null 2>&1 || fetch_rc=$?
            if (( fetch_rc != 0 )); then
              verification_reason="remote_task_fetch_failed:$fetch_rc"
            elif git -C "$REPO_DIR" cat-file -e "${remote_head_sha}^{commit}" 2>/dev/null \
              && git -C "$REPO_DIR" merge-base --is-ancestor "$local_head_sha" "$remote_head_sha" 2>/dev/null; then
              remote_contains_head="true"
            fi
          fi
        fi

        if [[ -z "$verification_reason" ]] && wavemill_pr_aware_cleanup_enabled && [[ -n "$pr" ]]; then
          pr_lookup_status="attempted"
          if wavemill_fetch_pr_terminal_evidence "$pr"; then
            pr_lookup_status="ok"
            pr_state_evidence="$WAVEMILL_PR_EVIDENCE_STATE"
            pr_merged_at="$WAVEMILL_PR_EVIDENCE_MERGED_AT"
            pr_head_oid="$WAVEMILL_PR_EVIDENCE_HEAD_OID"
            pr_head_ref="$WAVEMILL_PR_EVIDENCE_HEAD_REF"
            pr_base_ref="$WAVEMILL_PR_EVIDENCE_BASE_REF"
            pr_merge_sha="$WAVEMILL_PR_EVIDENCE_MERGE_SHA"
            [[ "${WAVEMILL_CLASSIFY_ONLY:-0}" != "1" ]] && wavemill_record_pr_delivery_evidence "$issue" "$pr"
            if [[ "$pr_state_evidence" == "MERGED" ]]; then
              if [[ "$pr_base_ref" != "$base_branch" ]]; then
                classification="retain_unverifiable"
                verification_reason="pr_base_mismatch:${pr_base_ref:-unknown}"
              elif [[ -z "$pr_head_oid" ]]; then
                classification="retain_unverifiable"
                verification_reason="pr_head_oid_missing"
              elif [[ "$pr_head_oid" == "$local_head_sha" ]]; then
                classification="safe_terminal_pr_head"
                cleanup_authority="PR #${pr} merged into ${base_branch} with headRefOid exactly equal to local head ${local_head_sha}"
              elif change_identity_fresh "$REPO_DIR" "$pr_head_oid" "$local_head_sha" "$base_ref"; then
                classification="safe_patch_equivalent_pr"
                cleanup_authority="PR #${pr} merged into ${base_branch}; local and PR heads have the same change identity"
                patch_equivalence_scope="shared_base_change_identity"
                patch_cherry_status="equivalent"
              else
                classification="retain_unpublished"
                verification_reason="unique_local_patch"
                patch_cherry_status="unique_or_unverifiable"
              fi
            elif [[ "$pr_state_evidence" == "CLOSED" && -z "$pr_merged_at" ]]; then
              # A solo closed task is released by the terminal decision. A
              # challenge-pair arm (the decision has verified its merged
              # sibling) is released by that decision or by operator abandon
              # only while its head is recoverably published (HOK-3680).
              local closed_decision_authorized="false"
              if terminal_inbox_cleanup_active \
                || [[ "${cleanup_decision_action:-}" == "reap" || "${cleanup_decision_action:-}" == "archive-and-reap" ]]; then
                closed_decision_authorized="true"
              fi
              if [[ "$closed_decision_authorized" == "true" ]] && cleanup_task_is_solo "$issue"; then
                classification="safe_abandoned_closed_loser"
                cleanup_authority="terminal release decision authorized the closed task after evidence archive"
              elif [[ "$abandon_issue" == "$issue" || "$closed_decision_authorized" == "true" ]] \
                && [[ "$remote_contains_head" == "true" || "$pr_head_oid" == "$local_head_sha" ]]; then
                classification="safe_abandoned_closed_loser"
                if [[ "$abandon_issue" == "$issue" ]]; then
                  cleanup_authority="operator abandoned closed PR #${pr}; head is recoverably published"
                else
                  cleanup_authority="terminal release decision retired closed pair arm PR #${pr}; head is recoverably published"
                fi
              else
                classification="retain_closed_unmerged"
                if [[ "$abandon_issue" != "$issue" && "$closed_decision_authorized" != "true" ]]; then
                  verification_reason="closed_loser_requires_abandon"
                elif [[ "$remote_contains_head" != "true" && "$pr_head_oid" != "$local_head_sha" ]]; then
                  verification_reason="closed_loser_head_unpublished"
                else
                  verification_reason="closed_loser_sibling_not_merged"
                fi
              fi
            else
              classification="retain_unpublished"
              verification_reason="pr_not_terminal:${pr_state_evidence}"
            fi
          else
            pr_lookup_status="failed"
            classification="retain_unverifiable"
            verification_reason="pr_lookup_failed"
          fi
        fi

        if [[ -z "$verification_reason" && "$remote_contains_head" != "true" && -z "$classification" ]]; then
          if wavemill_pr_aware_cleanup_enabled && [[ -n "$pr" ]]; then
            classification="retain_unverifiable"
            verification_reason="pr_cleanup_unclassified"
          fi
          if [[ -z "$classification" ]]; then
            verification_reason="remote_missing_local_head"
          fi
        fi
      fi
    fi

    if [[ -z "$classification" ]]; then
      if [[ -n "$verification_reason" ]]; then
        case "$verification_reason" in
          remote_missing_local_head) classification="retain_unpublished" ;;
          *) classification="retain_unverifiable" ;;
        esac
      elif [[ "$merged_to_base" == "true" ]] || { [[ "$rev_list_ok" == "true" ]] && (( commits_ahead == 0 )); }; then
        classification="safe_ancestor"
        cleanup_authority="local head ${local_head_sha} is an ancestor of origin/${base_branch}"
      elif [[ "$remote_contains_head" == "true" ]]; then
        classification="safe_exact_remote"
        cleanup_authority="remote branch origin/${task_branch} carries local head ${local_head_sha}"
      else
        classification="retain_unverifiable"
        verification_reason="unclassified"
      fi
    fi

    # HOK-3089: archive-and-abandon for a PR-less terminal arm whose local
    # head was never published. Authority comes only from an explicit
    # WAVEMILL_CLEANUP_ABANDON_ISSUE (operator --abandon, or the monitor after
    # the primary sibling merged). The dirty gate above has already passed and
    # the TOCTOU re-check below still runs; the archive ref is pushed first so
    # deletion never loses the only copy of the head.
    if [[ -n "$issue" && "$abandon_issue" == "$issue" && -z "$pr" \
      && "$orphan_cleanup_candidate" != "true" && -n "$local_head_sha" \
      && "$remote_contains_head" != "true" \
      && "$classification" == "retain_unpublished" \
      && "$verification_reason" == "remote_missing_local_head" ]]; then
      local archive_ref="refs/archive/wavemill/${issue}"
      local archive_push_rc=0
      if [[ "${WAVEMILL_CLASSIFY_ONLY:-0}" == "1" ]]; then
        classification="safe_abandoned_pr_less_arm"
        cleanup_authority="operator abandon of PR-less arm ${issue}; head ${local_head_sha} would be archived to ${archive_ref}"
        verification_reason=""
      else
        wavemill_git_remote_with_timeout "$remote_timeout" -C "$REPO_DIR" push origin \
          "${local_head_sha}:${archive_ref}" >/dev/null 2>&1 || archive_push_rc=$?
        if (( archive_push_rc == 0 )); then
          classification="safe_abandoned_pr_less_arm"
          cleanup_authority="operator abandoned PR-less arm ${issue}; head ${local_head_sha} archived to ${archive_ref}"
          verification_reason=""
        else
          verification_reason="archive_push_failed:${archive_push_rc}"
        fi
      fi
    fi

    # An orphan directory cannot supply its own Git dirt check. Only a
    # delivered branch proof can authorize removing its generated markers.
    if [[ "$orphan_cleanup_candidate" == "true" ]]; then
      case "$classification" in
        safe_ancestor|safe_terminal_pr_head|safe_patch_equivalent_pr|safe_content_equivalent_pr) ;;
        retain_*) ;;
        *) classification="retain_unverifiable"; verification_reason="orphan_delivery_unverified" ;;
      esac
    fi

    if { terminal_inbox_cleanup_active || [[ "${cleanup_decision_action:-}" == "archive-and-reap" ]]; } \
      && [[ "$pr_state_evidence" == "MERGED" \
      && "$classification" == "retain_unpublished" \
      && "$verification_reason" == "unique_local_patch" ]]; then
      local archive_ref="refs/archive/wavemill/${issue}-${local_head_sha:0:8}"
      local archive_push_rc=0
      if [[ "${WAVEMILL_CLASSIFY_ONLY:-0}" == "1" ]]; then
        classification="safe_terminal_pr_head"
        cleanup_authority="terminal inbox decision will archive unique local commits to ${archive_ref} before reap"
        verification_reason=""
      else
        wavemill_git_remote_with_timeout "$remote_timeout" -C "$REPO_DIR" push origin \
          "${local_head_sha}:${archive_ref}" >/dev/null 2>&1 || archive_push_rc=$?
        if (( archive_push_rc == 0 )); then
          classification="safe_terminal_pr_head"
          cleanup_authority="terminal inbox decision archived unique local commits to ${archive_ref} before reap"
          verification_reason=""
        else
          verification_reason="archive_push_failed:${archive_push_rc}"
        fi
      fi
    fi

    if cleanup_outcome_is_retain "$classification"; then
      SAFE_CLEANUP_PRESERVATION_REASON="$preservation_reason"
      SAFE_CLEANUP_VERIFICATION_REASON="$verification_reason"
      commit_shas="$(git -C "$REPO_DIR" rev-list --max-count=20 "$task_branch" 2>/dev/null || true)"
      case "$verification_reason" in
        remote_missing_local_head|changed_after_pr_head|pr_closed_unmerged|pr_lookup_failed|pr_not_terminal:*|pr_base_mismatch:*|pr_head_oid_missing)
          commits_ahead="${commits_ahead:-}"
          ;;
        *)
          commits_ahead=""
          ;;
      esac
      if [[ "${WAVEMILL_CLASSIFY_ONLY:-0}" != "1" ]]; then
        if ! _wavemill_record_cleanup_decision "$classification" "unpushed_commits" "$verification_reason" "false"; then
          log_warn "  Failed to write preserved-branch incident marker for $task_branch"
        fi
        log_warn "  PRESERVED_UNPUSHED_WORK: $task_branch cleanup lacked authoritative delivery evidence (${classification}: ${verification_reason}); retained. $(_wavemill_cleanup_operator_guidance "$classification" "$task_branch" "$verification_reason")"
      fi
      WAVEMILL_CLEANUP_OUTCOME="$classification"
      _wavemill_build_cleanup_evidence_json
      return 10
    fi
  fi

  # HOK-3373: one positive-evidence verdict for "the task's local resources
  # are already gone". safe_noop used to mean both this and "refused to touch a
  # protected/non-task branch"; the shell called both safe while the TS reap
  # list reaped neither, so a delivered row whose worktree and branch were
  # already gone could never leave state (HOK-2595, operator state_mutate).
  # Positive evidence here: a task/* branch with no local branch and no live
  # worktree (absent, or an orphan dir holding only generated markers), so
  # nothing unpublished remains locally. A surviving remote branch does not
  # block removal. Delivery (merged PR / settled run) and ownership are the
  # callers' half of the proof (decideTerminalTask requires a MERGED PR and no
  # other row owning it). safe_noop keeps only "protected or non-task branch".
  if [[ -z "$classification" ]]; then
    if [[ "$branch_is_deletable" == "true" && "$local_branch_exists" != "true" ]] \
      && { [[ -z "$wt_dir" || ! -e "$wt_dir" ]] || [[ "$orphan_cleanup_candidate" == "true" ]]; }; then
      classification="safe_resources_absent"
      cleanup_authority="no local branch ${task_branch} and no live worktree; nothing unpublished remains locally"
    else
      classification="safe_noop"
    fi
  fi

  # Classify-only mode: destructive path (TOCTOU + deletion) is suppressed.
  # Publish evidence for the safe classification and return.
  if [[ "${WAVEMILL_CLASSIFY_ONLY:-0}" == "1" ]]; then
    WAVEMILL_CLEANUP_OUTCOME="$classification"
    _wavemill_build_cleanup_evidence_json
    return 0
  fi

  fi # skip_classification

  # TOCTOU guard: re-verify the worktree and branch head immediately before
  # deletion so a commit or edit landing after classification retains the
  # work instead of losing it.
  if [[ "$local_branch_exists" == "true" ]]; then
    if [[ -n "$wt_dir" && -d "$wt_dir" ]]; then
      local final_worktree_identity
      final_worktree_identity="$(wavemill_task_worktree_identity "$wt_dir" "$REPO_DIR")"
      if { [[ "$orphan_cleanup_candidate" == "true" ]] \
          && { [[ "$final_worktree_identity" != "$worktree_identity" ]] \
            || [[ -e "$wt_dir/.git" || -L "$wt_dir/.git" ]] \
            || ! wavemill_orphan_dir_scan "$wt_dir" >/dev/null 2>&1; }; } \
        || { [[ "$orphan_cleanup_candidate" != "true" ]] \
          && [[ "$final_worktree_identity" != "valid" ]]; }; then
        final_check_passed="false"
        if ! _wavemill_record_cleanup_decision "retain_orphan_dir" "orphan_worktree" "$final_worktree_identity" "false"; then
          log_warn "  Failed to write preserved-branch incident marker for $task_branch"
        fi
        log_warn "  PRESERVED_ORPHAN_DIR: ${wt_dir} became invalid worktree before deletion ($final_worktree_identity); retained (branch=${task_branch})."
        WAVEMILL_CLEANUP_OUTCOME="retain_orphan_dir"
        return 10
      fi

      if [[ "$orphan_cleanup_candidate" != "true" ]] \
        && { ! final_dirty="$(wavemill_worktree_dirty_status "$wt_dir")" || [[ -n "$final_dirty" ]]; }; then
        final_check_passed="false"
        if ! _wavemill_record_cleanup_decision "retain_dirty" "dirty_worktree" "worktree_dirty_before_deletion" "false"; then
          log_warn "  Failed to write preserved-branch incident marker for $task_branch"
        fi
        log_warn "  PRESERVED_DIRTY_WORKTREE: ${wt_dir} became dirty before deletion; retained (branch=${task_branch}). $(_wavemill_cleanup_operator_guidance retain_dirty "$task_branch")"
        WAVEMILL_CLEANUP_OUTCOME="retain_dirty"
        return 10
      fi
    fi
    if ! final_head_sha="$(git -C "$REPO_DIR" rev-parse --verify "${task_branch}^{commit}" 2>/dev/null)" \
      || [[ "$final_head_sha" != "$initial_head_sha" ]]; then
      local_head_sha="${final_head_sha:-$local_head_sha}"
      verification_reason="local_head_changed"
      SAFE_CLEANUP_PRESERVATION_REASON="unpushed_commits"
      SAFE_CLEANUP_VERIFICATION_REASON="$verification_reason"
      final_check_passed="false"
      commit_shas="$(git -C "$REPO_DIR" rev-list --max-count=20 "$task_branch" 2>/dev/null || true)"
      commits_ahead=""
      if ! _wavemill_record_cleanup_decision "retain_unverifiable" "unpushed_commits" "local_head_changed" "false"; then
        log_warn "  Failed to write preserved-branch incident marker for $task_branch"
      fi
      log_warn "  PRESERVED_UNPUSHED_WORK: $task_branch cleanup lacked authoritative git evidence (local_head_changed); retained. $(_wavemill_cleanup_operator_guidance retain_unverifiable "$task_branch" local_head_changed)"
      WAVEMILL_CLEANUP_OUTCOME="retain_unverifiable"
      return 10
    fi
    if [[ "$classification" == "safe_content_equivalent_pr" ]] \
      && { [[ "$(git -C "$REPO_DIR" rev-parse --verify "${base_ref}^{commit}" 2>/dev/null)" != "$base_sha" ]] \
        || ! wavemill_branch_content_matches_base "$base_ref" "$task_branch" "$pr_merge_sha"; }; then
      final_check_passed="false"
      SAFE_CLEANUP_VERIFICATION_REASON="content_proof_changed"
      _wavemill_record_cleanup_decision "retain_unverifiable" "delivery_unverified" "content_proof_changed" "false" 2>/dev/null || true
      WAVEMILL_CLEANUP_OUTCOME="retain_unverifiable"
      return 10
    fi
    final_check_passed="true"

    # Deletion requires a durable authority record. If the record cannot be
    # persisted, retain rather than delete without recorded authority.
    cleanup_decision_mode="$(wavemill_branch_deletion_mode)"
    cleanup_decision_would_delete="true"
    if ! _wavemill_record_cleanup_decision "$classification" "$classification" "" "true" "cleanup-decisions"; then
      log_warn "  Failed to persist cleanup authority record for $task_branch; retained without deletion"
      WAVEMILL_CLEANUP_OUTCOME="retain_unverifiable"
      return 10
    fi
  fi

  if [[ -n "$wt_dir" && -d "$wt_dir" ]]; then
    local wt_removal_rc=0
    local final_identity_check
    final_identity_check="$(wavemill_task_worktree_identity "$wt_dir" "$REPO_DIR")"

    if [[ "$final_identity_check" != "valid" ]]; then
      if wavemill_remove_orphan_task_dir "$wt_dir" "${task_branch#task/}"; then
        log "debug" "Removed orphan worktree directory: $wt_dir"
      else
        log_warn "  Orphan worktree cleanup failed: $wt_dir (identity=$final_identity_check)"
        WAVEMILL_CLEANUP_OUTCOME="operation_failed"
        _wavemill_record_cleanup_decision "operation_failed" "operation_failed" "orphan_worktree_removal_failed" "false" "cleanup-decisions" 2>/dev/null || true
        return 20
      fi
    else
      # HOK-3503/HOK-3475 archive-then-discard. Untracked evidence is hidden
      # from the dirty decision but still blocks `git worktree remove`, so it
      # is captured through the shared archive first and discarded only while
      # its bytes match what that capture verified. Any archive failure
      # discards nothing and retains the worktree for the next attempt.
      local untracked_evidence="" evidence_release_list="" discard_rc=0
      if ! untracked_evidence="$(wavemill_discard_mill_owned_untracked "$wt_dir" --list-evidence)"; then
        log_warn "  Could not read task evidence in worktree: $wt_dir; retained"
        WAVEMILL_CLEANUP_OUTCOME="operation_failed"
        SAFE_CLEANUP_VERIFICATION_REASON="evidence_archive_failed"
        _wavemill_record_cleanup_decision "operation_failed" "operation_failed" "evidence_archive_failed" "false" "cleanup-decisions" 2>/dev/null || true
        return 20
      fi
      if [[ -n "$untracked_evidence" ]]; then
        evidence_release_list="$(mktemp "${TMPDIR:-/tmp}/wavemill-evidence-release.XXXXXX")" \
          && [[ -n "$issue" ]] \
          && wavemill_run_tool archive-task-evidence.ts --issue="$issue" --slug="$(basename "$wt_dir")" \
            --repo-dir="$REPO_DIR" --worktree="$wt_dir" --release-list="$evidence_release_list" >/dev/null \
          || {
            [[ -n "$evidence_release_list" ]] && rm -f "$evidence_release_list"
            log_warn "  Could not archive task evidence before discard: $wt_dir; retained"
            WAVEMILL_CLEANUP_OUTCOME="operation_failed"
            SAFE_CLEANUP_VERIFICATION_REASON="evidence_archive_failed"
            _wavemill_record_cleanup_decision "operation_failed" "operation_failed" "evidence_archive_failed" "false" "cleanup-decisions" 2>/dev/null || true
            return 20
          }
      fi
      wavemill_discard_mill_owned_untracked "$wt_dir" "$evidence_release_list" || discard_rc=$?
      [[ -n "$evidence_release_list" ]] && rm -f "$evidence_release_list"
      if [[ "$discard_rc" -ne 0 ]]; then
        log_warn "  Could not discard declared mill output from task worktree: $wt_dir"
        WAVEMILL_CLEANUP_OUTCOME="operation_failed"
        return 20
      fi
      # Git's normal dirty-worktree refusal is the final race-safe guard for
      # real task work that appeared after the status snapshot.
      if wavemill_cleanup_run git -C "$REPO_DIR" worktree remove "$wt_dir" >>"${MILL_LOG_FILE:-/dev/null}" 2>/dev/null; then
        log "debug" "Removed worktree: $wt_dir"
      else
        log_warn "  Worktree cleanup failed: $wt_dir"
        WAVEMILL_CLEANUP_OUTCOME="operation_failed"
        _wavemill_record_cleanup_decision "operation_failed" "operation_failed" "worktree_remove_failed" "false" "cleanup-decisions" 2>/dev/null || true
        return 20
      fi
    fi
  fi

  if [[ "$local_branch_exists" == "true" && "$cleanup_decision_mode" == "disabled" ]]; then
    log "debug" "Branch cleanup disabled; retaining branch: $task_branch"
    WAVEMILL_CLEANUP_OUTCOME="retain_unverifiable"
    return 10
  fi

  if [[ "$local_branch_exists" == "true" ]]; then
    local branch_delete_flag="-D"
    [[ "$merged_to_current_head" == "true" ]] && branch_delete_flag="-d"
    if wavemill_cleanup_run git -C "$REPO_DIR" branch "$branch_delete_flag" "$task_branch" >>"${MILL_LOG_FILE:-/dev/null}" 2>/dev/null; then
      log "debug" "Deleted local branch: $task_branch"
    else
      log_warn "  Local branch cleanup failed after worktree removal: $task_branch"
      WAVEMILL_CLEANUP_OUTCOME="operation_failed"
      _wavemill_record_cleanup_decision "operation_failed" "operation_failed" "local_branch_delete_failed" "false" "cleanup-decisions" 2>/dev/null || true
      return 20
    fi
  fi

  WAVEMILL_CLEANUP_OUTCOME="$classification"
  return 0
}

# HOK-2972: one idempotent terminal deregistration path. Clears the arm from
# the monitor's in-memory registries (BRANCH_BY_ISSUE, SLUG_BY_ISSUE,
# PR_BY_ISSUE) so neither a later monitor tick nor a post-loop scan can
# recreate state rows, worktrees, or windows for it. Callers write the durable
# tombstone/delivery evidence first.
# HOK-3373: the parallel in-memory CLEANED set is gone. A loop over the
# registry skips a key deregistered earlier in the same pass through
# monitor_task_registered; whether an issue may be offered again is read from
# workflow state (delivered_issue_ids), so it survives a restart and never
# hides an aborted run.
# The arrays are monitor-local: startup preflight also runs these shared
# helpers before the monitor exists, so each array is touched only when it is
# declared (an implicit indexed array would treat HOK-#### issue IDs as
# arithmetic and abort under `set -u`).
monitor_deregister_terminal_task() {
  local issue="${1:-}" _registry
  [[ -n "$issue" ]] || return 0
  for _registry in BRANCH_BY_ISSUE SLUG_BY_ISSUE PR_BY_ISSUE; do
    if declare -p "$_registry" >/dev/null 2>&1; then
      unset "${_registry}[${issue}]" 2>/dev/null || true
    fi
  done
  return 0
}

# monitor_task_registered <issue>
# True while <issue> is still in the monitor's task registry. Loops over a
# snapshot of "${!BRANCH_BY_ISSUE[@]}" use it to skip a task an earlier
# iteration of the same pass deregistered (HOK-3373; replaces CLEANED).
monitor_task_registered() {
  local issue="${1:-}"
  [[ -n "$issue" ]] || return 1
  declare -p BRANCH_BY_ISSUE >/dev/null 2>&1 || return 1
  [[ -n "${BRANCH_BY_ISSUE[$issue]+x}" ]]
}

# HOK-3312: thin runner that calls the TS archive-task-residue tool. Writes
# residue under `.wavemill/evals/artifacts/<ISSUE>/retired-arm-residue/<ISO>/`
# BEFORE any destructive cleanup. Returns non-zero when the archive is
# incomplete; the caller must then retain the task rather than reap it.
# A fifth argument of `reuse-unchanged` accepts the newest archive when it
# already holds the current residue (HOK-3538). Only a caller that releases the
# residue through cleanup_release_archived_residue may pass it; one that resets
# and cleans the whole worktree needs a fresh archive.
cleanup_archive_residue_step() {
  local issue="$1" worktree="$2" branch="${3:-}" pr_number="${4:-}" reuse="${5:-}" pr_head="${6:-}"
  local base_branch rc=0 output verb="archived"
  CLEANUP_RESIDUE_ARCHIVE_PATH=""
  base_branch="$(effective_task_base_branch "$issue" 2>/dev/null || printf '%s\n' "${BASE_BRANCH:-main}")"
  if ! declare -F wavemill_run_tool >/dev/null 2>&1; then
    # Standalone/legacy context: cannot run the TS tool; retain and let the
    # async-job path pick it up next time.
    log_warn "  $issue archive-residue skipped: wavemill_run_tool unavailable"
    return 1
  fi
  local -a cmd=(archive-task-residue.ts --issue="$issue" --worktree="$worktree" --repo-dir="$REPO_DIR")
  [[ -n "$branch" ]] && cmd+=(--branch="$branch")
  [[ -n "$base_branch" ]] && cmd+=(--base-branch "$base_branch")
  [[ -n "$pr_number" ]] && cmd+=(--pr-number "$pr_number")
  [[ -n "$pr_head" ]] && cmd+=(--pr-head "$pr_head")
  [[ "$reuse" == "reuse-unchanged" ]] && cmd+=(--reuse-unchanged)
  output="$(wavemill_run_tool "${cmd[@]}" 2>/dev/null)" || rc=$?
  if (( rc != 0 )); then
    log_warn "  $issue archive-residue failed: $(printf '%s' "$output" | jq -r '.failureReason // "unknown"' 2>/dev/null || echo "unknown")"
    return 1
  fi
  local archive_path
  archive_path="$(printf '%s' "$output" | jq -r '.archivePath // empty' 2>/dev/null || true)"
  [[ "$(printf '%s' "$output" | jq -r '.reused // false' 2>/dev/null || true)" == "true" ]] && verb="archive reused"
  [[ -z "$archive_path" ]] || log "info" "  $issue task residue ${verb} at ${archive_path}"
  CLEANUP_RESIDUE_ARCHIVE_PATH="$archive_path"
  return 0
}

# HOK-3528: take out of a task worktree exactly the residue a completed
# archive holds, and nothing else. This replaces a blind reset + clean between
# the archive and the removal, which destroyed anything written after the
# archive snapshot.
#
#   - tracked edits: the archived diff.patch is reverse-applied. `git apply`
#     is all-or-nothing and refuses unless the files still carry the archived
#     content, so a file edited after the archive is left as it is.
#   - untracked files: removed only while byte-identical to the archived
#     copy. Declared mill output is skipped; it keeps its own verified discard
#     in safe_remove_task_worktree_and_branch (mill-owned-paths).
#   - the worktree must still be at the head the archive recorded.
#
# This classifies nothing. Whatever it leaves behind is still seen by
# safe_remove_task_worktree_and_branch, which stays the final guard: a
# non-zero return here, or any dirt that guard finds afterwards, retains the
# worktree. On success CLEANUP_RESIDUE_ARCHIVED_HEAD carries the archived
# head for that guard's expected-head check.
cleanup_release_archived_residue() {
  local issue="$1" worktree="$2" archive="${3:-}"
  local archived_head="" current_head="" tree_status="" rel=""
  CLEANUP_RESIDUE_ARCHIVED_HEAD=""
  if [[ -z "$archive" || ! -f "$archive/index.json" || ! -f "$archive/diff.patch" ]]; then
    log_warn "  $issue archived residue not released: no completed archive to verify against"
    return 1
  fi
  # Only a registered worktree is handed to git: from a plain directory git
  # would walk up and edit the enclosing checkout instead (HOK-2595).
  if ! task_worktree_path_status "$worktree" >/dev/null 2>&1; then
    log_warn "  $issue archived residue not released: ${worktree} is not a registered task worktree"
    return 1
  fi
  archived_head="$(jq -r '.localHead // empty' "$archive/index.json" 2>/dev/null || true)"
  # allow-settled-attempt: read-only rev-parse behind the resolver gate (HOK-3528)
  current_head="$(git -C "$worktree" rev-parse HEAD 2>/dev/null || true)"
  if [[ -z "$archived_head" || "$archived_head" != "$current_head" ]]; then
    log_warn "  $issue archived residue not released: head moved after the archive (${archived_head:-unknown} -> ${current_head:-unknown})"
    return 1
  fi
  if [[ -s "$archive/diff.patch" ]]; then
    # allow-settled-attempt: read-only status behind the resolver gate (HOK-3528)
    tree_status="$(git -C "$worktree" status --porcelain --untracked-files=no 2>/dev/null)" || return 1
    # The archive holds worktree-vs-HEAD. A path staged and then edited again
    # (both status columns set) has a staged version the archive does not
    # hold, so the index is left alone and the worktree retained.
    if grep -qE '^[^ ?!][^ ?!]' <<<"$tree_status"; then
      log_warn "  $issue archived residue not released: a staged path was edited again and the archive holds only its worktree version"
      return 1
    fi
    if grep -qE '^[^ ?!]' <<<"$tree_status"; then
      # Index only; working files are not touched.
      # allow-settled-attempt: index-only reset behind the resolver gate (HOK-3528)
      git -C "$worktree" reset -q >/dev/null 2>&1 || return 1
    fi
    # allow-settled-attempt: verified reverse-apply of the archived patch behind the resolver gate (HOK-3528)
    if ! git -C "$worktree" apply -R --whitespace=nowarn "$archive/diff.patch" >/dev/null 2>&1; then
      log_warn "  $issue archived residue not released: tracked files changed after the archive"
      return 1
    fi
  fi
  while IFS= read -r -d '' rel; do
    [[ -n "$rel" && "$rel" != /* && "$rel" != *../* ]] || return 1
    wavemill_mill_owned_path "$rel" && continue
    [[ -e "$worktree/$rel" || -L "$worktree/$rel" ]] || continue
    if [[ -f "$worktree/$rel" && ! -L "$worktree/$rel" && -f "$archive/untracked/$rel" ]] \
      && cmp -s "$worktree/$rel" "$archive/untracked/$rel"; then
      rm -f -- "${worktree:?}/${rel:?}" || return 1
    else
      log_warn "  $issue archived residue not released: ${rel} changed after the archive"
      return 1
    fi
  done < <(jq -j '.untrackedFiles[]? | (., "\u0000")' "$archive/index.json" 2>/dev/null)
  CLEANUP_RESIDUE_ARCHIVED_HEAD="$archived_head"
  return 0
}

# Canonical completed-task cleanup order:
# 1. archive artifacts, 2. close pane/window, 3. remove worktree,
# 4. remove local branch, 5. remove eligible remote branch,
# 6. prune hooks/worktrees, 7. reset retry state and remove task state.
cleanup_completed_task() {
  local issue="$1"
  local slug="$2"
  local session="${SESSION:-${WAVEMILL_SESSION:-wavemill}}"
  local completion_reason="${3:-}"
  local win="$issue-$slug"
  local release_rc=0
  local pr=""
  local cleanup_candidate_json=""
  local cleanup_decision_action=""
  local cleanup_decision_role="primary"
  local decision_rc=0

  pr=$(jq -r --arg i "$issue" '.tasks[$i].pr // empty' "$STATE_FILE" 2>/dev/null || true)
  if [[ -z "$pr" ]] && declare -p PR_BY_ISSUE >/dev/null 2>&1; then
    pr="${PR_BY_ISSUE[$issue]:-}"
  fi

  # A closed challenge loser can reach cleanup before its sibling's merge is
  # visible. Keep the primary row until its deferred terminal/Linear
  # reconciliation is durable; otherwise reaping it loses the only Linear
  # writer before the sibling merge can move the shared issue to Done.
  local cleanup_outcome=""
  cleanup_outcome="$(jq -r --arg issue "$issue" '.tasks[$issue].lifecycle.workflowOutcome // empty' "$STATE_FILE" 2>/dev/null || true)"
  local cleanup_challenge_role
  cleanup_challenge_role="$(jq -r --arg issue "$issue" '.tasks[$issue].challengeRole // .tasks[$issue].lifecycle.challengeRole // .tasks[$issue].lifecycle.launchContract.challengeRole // empty' "$STATE_FILE" 2>/dev/null || true)"
  if [[ "$cleanup_outcome" == "aborted" && "$cleanup_challenge_role" == "challenger" ]]; then
    cleanup_decision_role="aborted-arm"
  fi
  if [[ "$cleanup_outcome" == "closed" && -n "$pr" \
    && "${WAVEMILL_TERMINAL_RECONCILER_LOADED:-0}" == "1" ]]; then
    wavemill_reconcile_terminal "$session" "$issue" "pr_closed_unmerged" "$pr" || true
    local terminal_marker_key terminal_linear_applied
    terminal_marker_key="$(wavemill_terminal_marker_key "pr_closed_unmerged" "$pr")"
    terminal_linear_applied="$(wavemill_terminal_marker_field "$issue" "$terminal_marker_key" "linearApplied")"
    if [[ "$terminal_linear_applied" != "true" ]]; then
      log "debug" "$issue cleanup deferred until closed-PR terminal reconciliation is durable"
      return 0
    fi
  fi

  local wt_dir="${WORKTREE_ROOT}/${slug}"
  local task_branch="task/${slug}"
  local feature_dir="${wt_dir}/features/${slug}"
  # HOK-3373: the cleanup decision's markers and retry budget live in the
  # task's feature dir only while its worktree exists. For a task whose
  # worktree is already gone they live under the repo's .wavemill, so the
  # decision can still run (and reap via safe_resources_absent) without any
  # writer recreating the dead worktree path (the HOK-2595 orphan).
  local decision_dir decision_head
  decision_dir="$(cleanup_hold_dir "$issue" "$wt_dir")"
  decision_head="$(cleanup_hold_head "$wt_dir")"
  [[ -d "$wt_dir" ]] || mkdir -p "$decision_dir" 2>/dev/null || true

  # HOK-3312: the TS decider owns the reap / archive-and-reap / retain / kept
  # decision. The monitor runs it as a tracked async job (HOK-3206) and
  # consumes its condition-keyed verdict; this call site is a thin executor.
  # Pane liveness is NOT an input: lifecycle decides release for terminal tasks.
  if terminal_inbox_cleanup_active; then
    # Standalone `wavemill cleanup <issue> --execute` entry: the TS decider
    # already ran in the CLI and decided to execute, so bypass the async job.
    cleanup_decision_action="reap"
  elif declare -F cleanup_decision_launch_job >/dev/null 2>&1; then
    cleanup_decision_action="$(cleanup_decision_launch_job "$decision_dir" "$issue" "$cleanup_decision_role" "$feature_dir" "$wt_dir")" || decision_rc=$?
    case "$decision_rc" in
      0) : ;;
      4)
        # Decision still pending (async job running or backing off).
        return 0
        ;;
      *)
        set_task_lifecycle_disposition "$issue" "" "verification-required" "cleanup-decision-exhausted" "cleanup_completed_task" 2>/dev/null || true
        return 0
        ;;
    esac
  else
    # Legacy direct-call contexts (older tests): default to reap.
    # Clear decision_head so the physical step runs the full classifier
    # (no TS decision was made, so post-decision mode must not be used).
    cleanup_decision_action="reap"
    decision_head=""
  fi

  case "$cleanup_decision_action" in
    kept|not-terminal|held|'')
      log "debug" "$issue cleanup verdict '${cleanup_decision_action:-none}'; skipping reap"
      return 0
      ;;
    retain)
      local retention_reason
      retention_reason="$(jq -r '.detail.decision.refusalReason // empty' "$decision_dir/$CLEANUP_DECISION_RESULT_MARKER" 2>/dev/null || true)"
      [[ -n "$retention_reason" ]] || retention_reason="cleanup-decision-retain"
      set_task_lifecycle_disposition "$issue" "" "retained" "$retention_reason" "cleanup_completed_task" 2>/dev/null || true
      declare -F set_window_attention_state >/dev/null 2>&1 && set_window_attention_state "$win" "needs-user"
      cleanup_hold_record "$decision_dir" "$issue" "$decision_head" "$retention_reason" "head,operator-event,remote,deadline" \
        "$(jq -c '.detail' "$decision_dir/$CLEANUP_DECISION_RESULT_MARKER" 2>/dev/null)" \
        || log_warn "  $issue cleanup verdict 'retain' (${retention_reason}); keeping task state"
      return 0
      ;;
    archive-and-reap|reap) : ;;
    *)
      log_warn "  $issue cleanup verdict '${cleanup_decision_action}' unexpected; treating as retain"
      return 1
      ;;
  esac

  if cleanup_episode_enabled; then
    cleanup_candidate_json="$(cleanup_episode_candidate_json "$issue" "$slug" "" "$pr" 2>/dev/null || true)"
  fi

  set_task_lifecycle_disposition "$issue" "" "reaping" "" "cleanup_completed_task" 2>/dev/null || true

  # Preserve the task evidence while its live feature directory still exists.
  # The archive-and-reap path below resets and cleans the worktree; archiving
  # afterwards would treat the just-captured stage results as stale prior
  # artifacts and remove them from the canonical archive.
  if ! archive_stage_artifacts "$issue" "$slug"; then
    cleanup_decision_mark_spent "$decision_dir" "$issue" "$decision_head" "archive-stage-artifacts-failed" 2>/dev/null || true
    bounded_retry_increment "$decision_dir" "${CLEANUP_DECISION_JOB_BUCKET:-cleanup-decision-job}" \
      "$decision_head" "" "archive-stage-artifacts-failed" >/dev/null 2>&1 || true
    set_task_lifecycle_disposition "$issue" "" "verification-required" "archive-stage-artifacts-failed" "cleanup_completed_task" 2>/dev/null || true
    log_warn "  $issue cleanup could not archive task evidence; keeping resources"
    return 0
  fi

  # HOK-3312: for archive-and-reap verdicts, snapshot the residue BEFORE any
  # destructive step. A failure retains the task; the destructive cleanup
  # and tombstone are skipped. The archive directory on disk still carries
  # the inspectable partial residue for operator inspection.
  if [[ "$cleanup_decision_action" == "archive-and-reap" ]]; then
    if declare -F cleanup_archive_residue_step >/dev/null 2>&1; then
      local pr_head_for_archive
      pr_head_for_archive="$(jq -r '.detail.decision.pr.headRefOid // .detail.decision.pr.mergeCommitOid // empty' "$decision_dir/$CLEANUP_DECISION_RESULT_MARKER" 2>/dev/null || true)"
      if ! cleanup_archive_residue_step "$issue" "$wt_dir" "$task_branch" "$pr" "" "$pr_head_for_archive"; then
        set_task_lifecycle_disposition "$issue" "" "verification-required" "archive-residue-failed" "cleanup_completed_task" 2>/dev/null || true
        declare -F set_window_attention_state >/dev/null 2>&1 && set_window_attention_state "$win" "needs-user"
        log_warn "  $issue cleanup archive-residue failed; keeping task state"
        return 1
      fi
      # Reset the worktree so the destructive cleanup below sees a clean tree.
      # The residue was already archived under .wavemill/evals/artifacts/<ID>/.
      if [[ -d "$wt_dir" ]]; then
        git -C "$wt_dir" reset --hard HEAD >/dev/null 2>&1 || true
        git -C "$wt_dir" clean -fdx >/dev/null 2>&1 || true
      fi
    fi
    # Archive-and-reap on a PR-less arm needs abandon authority to delete
    # the unpublished head; the residue bundle carries the discarded tip.
    if [[ -z "$pr" ]]; then
      export WAVEMILL_CLEANUP_ABANDON_ISSUE="$issue"
    fi
  fi

  # HOK-3312: pane release is unconditional for terminal tasks. The TS
  # decider's verdict proves the task is terminal; any process in the pane
  # is finished by lifecycle. The shared primitive still returns non-zero on
  # genuine tmux failures (not live-process signals); we log and defer.
  if declare -F wavemill_release_terminal_pane >/dev/null 2>&1; then
    wavemill_release_terminal_pane "$session" "$issue" "$slug" "${completion_reason:-completed}" "$pr" || release_rc=$?
  else
    # Legacy fallback for contexts that source wavemill-common.sh without
    # terminal-reconciler.sh (no archive/record support). HOK-3359: still
    # routed through the one teardown (wavemill_cleanup_run gates the whole
    # settle/terminate/record/kill sequence so a dry-run `wavemill cleanup`
    # without --execute stays a no-op, same as the raw kill-window before).
    wavemill_cleanup_run stage_agent_teardown "$issue" "$feature_dir" "terminal-cleanup" \
      --worktree "${WORKTREE_ROOT}/${slug}" --no-settle || release_rc=$?
    if [[ "$release_rc" -eq 0 ]]; then
      rm -f "/tmp/wavemill-${session}-${issue}.hook" 2>/dev/null || true
    fi
  fi

  if [[ "$release_rc" -ne 0 ]]; then
    local release_reason="${WAVEMILL_PANE_RELEASE_BLOCK_REASON:-tmux-window-close-failed}"
    cleanup_decision_mark_spent "$decision_dir" "$issue" "$decision_head" "$release_reason" 2>/dev/null || true
    bounded_retry_increment "$decision_dir" "${CLEANUP_DECISION_JOB_BUCKET:-cleanup-decision-job}" \
      "$decision_head" "" "$release_reason" >/dev/null 2>&1 || true
    set_task_lifecycle_disposition "$issue" "" "verification-required" "$release_reason" "cleanup_completed_task" 2>/dev/null || true
    declare -F set_window_attention_state >/dev/null 2>&1 && set_window_attention_state "$win" "needs-user"
    log_warn "  $issue cleanup could not close tmux window (${release_reason}); keeping task state"
    return 1
  fi

  log "debug" "Closed window: $win"

  local cleanup_rc=0
  local cleanup_outcome=""
  local cleanup_remote_status=0
  if [[ -n "$cleanup_candidate_json" ]]; then
    CLEANUP_EPISODE_CURRENT_FINGERPRINT="$(printf '%s' "$cleanup_candidate_json" | jq -r '.fingerprint // empty' 2>/dev/null || true)"
  else
    CLEANUP_EPISODE_CURRENT_FINGERPRINT=""
  fi
  safe_remove_task_worktree_and_branch "$wt_dir" "$task_branch" "$(effective_task_base_branch "$issue" 2>/dev/null || printf '%s\n' "${BASE_BRANCH:-main}")" "cleanup_completed_task" "$issue" "$pr" "$decision_head" || cleanup_rc=$?
  cleanup_outcome="${WAVEMILL_CLEANUP_OUTCOME:-}"
  CLEANUP_EPISODE_CURRENT_FINGERPRINT=""
  # HOK-3312: safe_remove_* operates on the physical steps the TS decider
  # already blessed. A non-zero rc here is a physical/environment failure
  # (git corruption, tmux crash, remote failure), not a cleanup decision.
  # The task is preserved so the next monitor tick retries.
  if [[ "$cleanup_rc" -eq 20 ]] || cleanup_outcome_is_failed "$cleanup_outcome"; then
    local cleanup_failure_reason="worktree-or-local-branch-cleanup-failed"
    [[ "$SAFE_CLEANUP_VERIFICATION_REASON" == "evidence_archive_failed" ]] \
      && cleanup_failure_reason="archive-stage-artifacts-failed"
    cleanup_decision_mark_spent "$decision_dir" "$issue" "$decision_head" "$cleanup_failure_reason" 2>/dev/null || true
    bounded_retry_increment "$decision_dir" "${CLEANUP_DECISION_JOB_BUCKET:-cleanup-decision-job}" \
      "$decision_head" "" "$cleanup_failure_reason" >/dev/null 2>&1 || true
    set_task_lifecycle_disposition "$issue" "" "verification-required" "$cleanup_failure_reason" "cleanup_completed_task" 2>/dev/null || true
    if [[ "$SAFE_CLEANUP_VERIFICATION_REASON" == "evidence_archive_failed" ]]; then
      # Retain and retry through the cleanup episode; this is a handled
      # evidence refusal, not an unexpected monitor command failure.
      return 0
    fi
    return 1
  elif [[ "$cleanup_rc" -eq 10 ]]; then
    if [[ -z "$decision_head" ]] && cleanup_outcome_is_retain "$cleanup_outcome"; then
      # Legacy path (no TS decider): rc 10 is a retain classification from the
      # full classifier, not head drift. Reset the "reaping" disposition that was
      # set before the physical step and do not charge the retry budget.
      # unique_local_patch / changed_after_pr_head: the operator must verify
      # whether local-only commits are safe to drop before anything is deleted —
      # use verification-required and request attention even on the legacy path.
      # All other retain outcomes use "retained" (no retry can turn dirty or
      # truly unpublished work into deletable work).
      local legacy_verification_reason="${SAFE_CLEANUP_VERIFICATION_REASON:-}"
      local legacy_disposition="retained"
      case "$legacy_verification_reason" in
        unique_local_patch|changed_after_pr_head)
          legacy_disposition="verification-required"
          ;;
      esac
      set_task_lifecycle_disposition "$issue" "" "$legacy_disposition" \
        "${cleanup_outcome:-local-work-preserved}" "cleanup_completed_task" 2>/dev/null || true
      cleanup_decision_mark_spent "$decision_dir" "$issue" "" "$cleanup_outcome" 2>/dev/null || true
      if [[ "$legacy_disposition" == "verification-required" ]]; then
        declare -F set_window_attention_state >/dev/null 2>&1 && set_window_attention_state "$win" "needs-user"
        log_warn "  $issue cleanup deferred by physical step (${cleanup_outcome:-local-work-preserved}); will retry"
      fi
    else
      # rc 10 from post-decision mode: head drifted between decision and physical
      # step. Hand back to the decider without charging the retry budget so a
      # benign head change does not exhaust bounded-retry.
      cleanup_decision_mark_spent "$decision_dir" "$issue" "$decision_head" "head-drift" 2>/dev/null || true
    fi
    return 1
  elif [[ "$cleanup_rc" -ne 0 ]] || cleanup_outcome_is_retain "$cleanup_outcome"; then
    local verification_reason="${SAFE_CLEANUP_VERIFICATION_REASON:-}"
    local preservation_reason="${SAFE_CLEANUP_PRESERVATION_REASON:-}"
    local episode_outcome="${cleanup_outcome:-local-work-preserved}"
    # A physical-step preservation that is a legitimate "keep local work"
    # outcome (retain_dirty / retain_unpublished / retain_closed_unmerged /
    # retain_unverifiable) is `retained`, not `transient`: no retry can turn
    # dirty or unpushed work into deletable work. Only reasons that reflect a
    # transient inability to verify (network/remote lookup) are `transient`.
    local episode_disposition="retained"
    local episode_failure_class="expected-preservation"
    local lifecycle_resource_disposition="retained"
    case "$verification_reason" in
      base_fetch_failed:*|remote_head_lookup_failed:*|remote_task_fetch_failed:*|origin_base_unresolvable)
        episode_disposition="transient"
        episode_failure_class="transient"
        lifecycle_resource_disposition="verification-required"
        # Transient reasons keep the raw lookup-failure string as the
        # outcome so operators see what network step failed.
        episode_outcome="$verification_reason"
        ;;
      unique_local_patch|changed_after_pr_head)
        # HOK-3312: a merged PR whose local branch carries commits the PR
        # head doesn't is ambiguous — the operator must verify whether the
        # extra work is safe to drop before anything is deleted. Record
        # `verification-required`; keep the physical-step classification
        # ($cleanup_outcome, e.g. retain_unpublished) as the reason so the
        # terminal inbox surfaces the right remediation.
        lifecycle_resource_disposition="verification-required"
        ;;
      *)
        if [[ -n "$preservation_reason" ]]; then
          episode_outcome="$preservation_reason"
        fi
        ;;
    esac
    local log_detail="$episode_outcome"
    [[ -n "$verification_reason" ]] && log_detail="${episode_outcome}: ${verification_reason}"
    cleanup_decision_mark_spent "$decision_dir" "$issue" "$decision_head" "$episode_outcome" 2>/dev/null || true
    bounded_retry_increment "$decision_dir" "${CLEANUP_DECISION_JOB_BUCKET:-cleanup-decision-job}" \
      "$decision_head" "" "$episode_outcome" >/dev/null 2>&1 || true
    set_task_lifecycle_disposition "$issue" "" "$lifecycle_resource_disposition" "$episode_outcome" "cleanup_completed_task" 2>/dev/null || true
    declare -F set_window_attention_state >/dev/null 2>&1 && set_window_attention_state "$win" "needs-user"
    log_warn "  $issue cleanup deferred by physical step (${log_detail}); will retry"
    return 1
  fi

  if [[ "$cleanup_outcome" == "shadow_would_delete" ]]; then
    log "debug" "$issue cleanup ran in branch-deletion shadow mode; retaining local and remote branches"
    cleanup_remote_status=0
  elif ! cleanup_remote_task_branch "$issue" "$task_branch" "$pr"; then
    cleanup_remote_status=1
  else
    cleanup_remote_status=0
  fi

  if [[ "${cleanup_remote_status:-0}" -ne 0 ]]; then
    cleanup_decision_mark_spent "$decision_dir" "$issue" "$decision_head" "remote-branch-cleanup-unverified" 2>/dev/null || true
    bounded_retry_increment "$decision_dir" "${CLEANUP_DECISION_JOB_BUCKET:-cleanup-decision-job}" \
      "$decision_head" "" "remote-branch-cleanup-unverified" >/dev/null 2>&1 || true
    set_task_lifecycle_disposition "$issue" "" "verification-required" "remote-branch-cleanup-unverified" "cleanup_completed_task" 2>/dev/null || true
    return 1
  fi

  wavemill_cleanup_run git -C "$REPO_DIR" worktree prune >>"${MILL_LOG_FILE:-/dev/null}" 2>/dev/null || true
  reconciliation_lease_release "${WORKTREE_ROOT}/${slug}/features/${slug}" 2>/dev/null || true
  rm -f "${WORKTREE_ROOT}/${slug}/features/${slug}/.pane-release-blocked.json" 2>/dev/null || true
  rm -f "/tmp/wavemill-${session}-${issue}.hook" 2>/dev/null || true
  if [[ -n "$cleanup_candidate_json" ]]; then
    cleanup_episode_record_outcome "$issue" "reaped" "none" "cleanup-complete" "$cleanup_candidate_json" "" 2>/dev/null || true
  fi
  set_task_lifecycle_disposition "$issue" "" "reaped" "" "cleanup_completed_task" 2>/dev/null || true
  if ! write_terminal_task_tombstone "$issue" "cleanup_completed_task" "${completion_reason:-cleanup_completed_task}" "${cleanup_outcome:-reaped}" ""; then
    set_task_lifecycle_disposition "$issue" "" "verification-required" "terminal-tombstone-write-failed" "cleanup_completed_task" 2>/dev/null || true
    log_warn "  $issue cleanup could not write terminal tombstone; keeping task state"
    return 1
  fi
  remove_task_state "$issue"
  monitor_deregister_terminal_task "$issue"
  # The settled run's out-of-worktree decision dir must not answer for a
  # later run of the same issue.
  [[ "$decision_dir" == */terminal-cleanup/"$issue" ]] && rm -rf "$decision_dir" 2>/dev/null || true

  if [[ -n "$completion_reason" ]]; then
    log "$issue: Complete ($completion_reason)"
  else
    log "$issue: Complete"
  fi
}

challenge_eval_hard_failure_max_retries() {
  local max_retries
  if [[ -n "${WAVEMILL_EVAL_HARD_FAILURE_MAX_RETRIES+x}" && "$WAVEMILL_EVAL_HARD_FAILURE_MAX_RETRIES" =~ ^[0-9]+$ ]]; then
    printf '%s\n' "$WAVEMILL_EVAL_HARD_FAILURE_MAX_RETRIES"
    return
  fi

  max_retries=$(wavemill_load_config "$REPO_DIR" | jq -r '.challenge.eval.hardFailureRetryMaxAttempts // 2' 2>/dev/null || echo "2")
  if [[ "$max_retries" =~ ^[0-9]+$ ]]; then
    printf '%s\n' "$max_retries"
  else
    printf '2\n'
  fi
}

# The observer's findings are the highest-signal output in the backstage window,
# while the tend loop prints a single repeated status line. Give the observer the
# larger pane.
#
# Idempotent by construction: it swaps only when the observer is currently the
# smaller pane, so repeated startup/reconcile passes converge instead of
# flip-flopping the layout on every run.
wavemill_promote_observer_pane() {
  local observer_pane="${1:-}" tend_pane="${2:-}"
  [[ -n "$observer_pane" && -n "$tend_pane" ]] || return 0
  [[ "$observer_pane" != "$tend_pane" ]] || return 0
  command -v tmux >/dev/null 2>&1 || return 0

  local observer_area tend_area
  observer_area="$(wavemill_pane_area "$observer_pane")" || return 0
  tend_area="$(wavemill_pane_area "$tend_pane")" || return 0

  if (( observer_area < tend_area )); then
    # -d here is the destination via -t; swap-pane's own -d flag is a boolean
    # ("stay on the current pane"), so the target must be passed with -t.
    tmux swap-pane -s "$observer_pane" -t "$tend_pane" >/dev/null 2>&1 || return 0
  fi
  return 0
}

wavemill_list_backstage_panes_by_title() {
  local session_name="${1:?session required}" window_name="${2:?window required}" title="${3:?title required}"
  tmux list-panes -t "=$session_name:$window_name" -F '#{pane_id}	#{pane_dead}	#{pane_title}' 2>/dev/null \
    | awk -F '\t' -v title="$title" '$3 == title { print $1 "\t" $2; found = 1 } END { exit found ? 0 : 1 }'
}

wavemill_reconcile_backstage_service_pane() {
  local session_name="${1:?session required}" window_name="${2:?window required}" title="${3:?title required}" command="${4:?command required}" mode="${5:?mode required}" split_target="${6:?split target required}"
  # The one owner of where each backstage pane goes and how large it starts.
  local -a geometry=(--vertical --percent 50)
  case "$title" in
    "$WAVEMILL_BACKSTAGE_TEND_PANE_TITLE") geometry=(--horizontal --before --percent 60) ;;
    "$WAVEMILL_BACKSTAGE_JOBS_PANE_TITLE") geometry=(--horizontal --percent 40) ;;
  esac
  local panes pane_id pane_dead keeper="" keeper_dead="" first_pane="" first_dead="" action="" killed_count=0
  local -a pane_ids=() pane_dead_values=()

  [[ "$mode" == "reuse" || "$mode" == "restart" ]] || return 2
  tmux list-panes -t "=$session_name:$window_name" -F '#{pane_id}' >/dev/null 2>&1 || return 1

  panes="$(wavemill_list_backstage_panes_by_title "$session_name" "$window_name" "$title" 2>/dev/null || true)"
  while IFS=$'\t' read -r pane_id pane_dead; do
    [[ -n "$pane_id" ]] || continue
    pane_ids+=("$pane_id")
    pane_dead_values+=("$pane_dead")
    if [[ -z "$first_pane" ]]; then
      first_pane="$pane_id"
      first_dead="$pane_dead"
    fi
    if [[ -z "$keeper" && "$pane_dead" != "1" ]]; then
      keeper="$pane_id"
      keeper_dead="$pane_dead"
    fi
  done <<< "$panes"

  if [[ -z "$keeper" ]]; then
    keeper="$first_pane"
    keeper_dead="$first_dead"
  fi

  if [[ -n "$keeper" ]]; then
    local i
    for (( i = 0; i < ${#pane_ids[@]}; i++ )); do
      pane_id="${pane_ids[$i]}"
      [[ "$pane_id" != "$keeper" ]] || continue
      tmux kill-pane -t "$pane_id" >/dev/null 2>&1 || true
      killed_count=$((killed_count + 1))
    done

    if [[ "$mode" == "restart" || "$keeper_dead" == "1" ]]; then
      tmux respawn-pane -k -t "$keeper" "$command" >/dev/null 2>&1 || return 1
      action="respawned"
    else
      action="reused"
    fi
    wavemill_set_tmux_pane_title "$keeper" "$title"
    printf '%s\t%s\t%s\n' "$keeper" "$action" "$killed_count"
    return 0
  fi

  keeper="$(term_split "$split_target" --detached "${geometry[@]}" --cwd "${REPO_DIR:-$PWD}" --print-handle -- "$command" 2>/dev/null || true)"
  [[ -n "$keeper" ]] || return 1
  wavemill_set_tmux_pane_title "$keeper" "$title"
  printf '%s\tcreated\t0\n' "$keeper"
}

wavemill_init_backstage_health_file() {
  local path="${1:?path required}"
  mkdir -p "$(dirname "$path")"
  [[ -f "$path" ]] || printf '{}\n' > "$path"
}

wavemill_write_backstage_health() {
  local path="${1:?path required}" status="${2:?status required}" detail="${3:-}" attempt_count="${4:-0}" last_attempt_at="${5:-}" executor_pane_id="${6:-}" instance_count="${7:-}"
  wavemill_write_backstage_service_health "$path" "tend" "$status" "$detail" "$attempt_count" "$last_attempt_at" "$executor_pane_id" "" "$instance_count"
}

wavemill_write_backstage_service_health() {
  local path="${1:?path required}" service="${2:?service required}" status="${3:?status required}" detail="${4:-}" attempt_count="${5:-0}" last_attempt_at="${6:-}" pane_id="${7:-}" heartbeat_at="${8:-}" instance_count="${9:-}"
  local instance_count_json="null" lock_path owner error_file error_detail
  if [[ "$instance_count" =~ ^[0-9]+$ ]]; then
    instance_count_json="$instance_count"
  fi
  lock_path="${path}.lock"
  if ! wavemill_init_backstage_health_file "$path"; then
    printf 'Backstage %s health write failed (non-critical): lock=%s owner=unavailable error=health initialization failed\n' \
      "$service" "$lock_path" >&2
    return 0
  fi
  error_file="$(mktemp "${TMPDIR:-/tmp}/wavemill-health-write.XXXXXX")" || error_file="/dev/null"
  if state_mutate "$path" '
    .updatedAt = $updatedAt
    | .services = (.services // {})
    | .services[$service] = ((.services[$service] // {}) + {
        updatedAt: $updatedAt,
        status: $status,
        detail: (if $detail == "" then null else $detail end),
        restartAttemptCount: $attemptCount,
        lastRestartAttemptAt: (if $lastAttemptAt == "" then null else $lastAttemptAt end),
        paneId: (if $paneId == "" then null else $paneId end),
        heartbeatAt: (if $heartbeatAt == "" then null else $heartbeatAt end),
        instanceCount: $instanceCount
      })
    | if $service == "tend" then
        .status = $status
        | .detail = (if $detail == "" then null else $detail end)
        | .restartAttemptCount = $attemptCount
        | .lastRestartAttemptAt = (if $lastAttemptAt == "" then null else $lastAttemptAt end)
        | .executorPaneId = (if $paneId == "" then null else $paneId end)
        | .instanceCount = $instanceCount
      else . end
  ' \
    --arg updatedAt "$(date -u +"%Y-%m-%dT%H:%M:%SZ")" \
    --arg service "$service" \
    --arg status "$status" \
    --arg detail "$detail" \
    --argjson attemptCount "${attempt_count:-0}" \
    --arg lastAttemptAt "$last_attempt_at" \
    --arg paneId "$pane_id" \
    --arg heartbeatAt "$heartbeat_at" \
    --argjson instanceCount "$instance_count_json" 2>"$error_file"
  then
    [[ "$error_file" == "/dev/null" ]] || rm -f "$error_file"
    return 0
  fi

  owner="$(cat "$lock_path/owner.json" 2>/dev/null || true)"
  error_detail="$(cat "$error_file" 2>/dev/null || true)"
  [[ "$error_file" == "/dev/null" ]] || rm -f "$error_file"
  printf 'Backstage %s health write failed (non-critical): lock=%s owner=%s error=%s\n' \
    "$service" "$lock_path" "${owner:-unavailable}" "${error_detail:-unknown}" >&2
  # A release that failed leaves the lock owned by this still-running process,
  # which no later writer can reclaim. Ask the lock module to release it again:
  # it removes only a lock this process owns, so another writer's is untouched.
  state_lock_release "$lock_path" 2>/dev/null || true
  return 0
}

wavemill_iso8601_to_epoch() {
  local timestamp="${1-}" normalized_timestamp
  [[ -n "$timestamp" ]] || return 1

  # Node's toISOString() includes milliseconds, while BSD date's strptime
  # format used below does not. Epoch comparisons only need whole seconds.
  normalized_timestamp="$(printf '%s' "$timestamp" | sed -E 's/\.[0-9]+Z$/Z/')"

  if date -u -j -f "%Y-%m-%dT%H:%M:%SZ" "$normalized_timestamp" +%s >/dev/null 2>&1; then
    date -u -j -f "%Y-%m-%dT%H:%M:%SZ" "$normalized_timestamp" +%s
    return 0
  fi

  if date -u -d "$normalized_timestamp" +%s >/dev/null 2>&1; then
    date -u -d "$normalized_timestamp" +%s
    return 0
  fi

  return 1
}

wavemill_pick_usage_tip() {
  local tip_count="${#WAVEMILL_USAGE_TIPS[@]}"
  local tip_index="${WAVEMILL_TIP_INDEX:-}"

  if (( tip_count == 0 )); then
    printf 'Ctrl+B N: next done\n'
    return 0
  fi

  if [[ "$tip_index" =~ ^[0-9]+$ ]]; then
    printf '%s\n' "${WAVEMILL_USAGE_TIPS[tip_index % tip_count]}"
    return 0
  fi

  printf '%s\n' "${WAVEMILL_USAGE_TIPS[RANDOM % tip_count]}"
}

wavemill_repo_identity_root() {
  local repo_dir="${1:-$PWD}"
  local repo_root

  repo_root="$(git -C "$repo_dir" rev-parse --show-toplevel 2>/dev/null)" || repo_root=""
  if [[ -n "$repo_root" ]]; then
    printf '%s\n' "$repo_root"
    return 0
  fi

  (cd "$repo_dir" 2>/dev/null && pwd -P)
}

wavemill_slugify_session_part() {
  local value="${1-}"
  local slug

  slug="$(printf '%s' "$value" \
    | tr '[:upper:]' '[:lower:]' \
    | sed -E 's/[^a-z0-9-]+/-/g; s/-+/-/g; s/^-+//; s/-+$//')"

  if [[ -z "$slug" ]]; then
    slug="repo"
  fi

  printf '%s\n' "$slug"
}

wavemill_repo_session_hash() {
  local repo_root="${1:?repo root required}"
  local digest=""

  if command -v shasum >/dev/null 2>&1; then
    digest="$(printf '%s' "$repo_root" | shasum -a 256 | awk '{print substr($1, 1, 8)}')"
  elif command -v sha256sum >/dev/null 2>&1; then
    digest="$(printf '%s' "$repo_root" | sha256sum | awk '{print substr($1, 1, 8)}')"
  elif command -v md5 >/dev/null 2>&1; then
    digest="$(printf '%s' "$repo_root" | md5 | awk '{print substr($NF, 1, 8)}')"
  else
    digest="$(printf '%s' "$repo_root" | cksum | awk '{printf "%08d\n", $1 % 100000000}')"
  fi

  printf '%s\n' "$digest"
}

wavemill_default_session_name() {
  local repo_dir="${1:-$PWD}"
  local repo_root repo_basename repo_slug repo_hash

  repo_root="$(wavemill_repo_identity_root "$repo_dir")"
  repo_basename="$(basename "$repo_root")"
  repo_slug="$(wavemill_slugify_session_part "$repo_basename")"
  repo_hash="$(wavemill_repo_session_hash "$repo_root")"

  printf 'wavemill-%s-%s\n' "$repo_slug" "$repo_hash"
}

# ============================================================================
# LAYERED CONFIGURATION LOADING
# ============================================================================

# Format a task-scoped status/info/debug message so the task id appears first
# in the log pane. WARN/ERROR formatting is handled by separate helpers.
wavemill_task_log_message() {
  local task_id="${1:-}"
  shift || true
  local msg="$*"
  msg="${msg#"${msg%%[![:space:]]*}"}"

  if [[ -z "$task_id" ]]; then
    printf '%s\n' "$msg"
    return 0
  fi

  case "$msg" in
    "$task_id"*|"[$task_id]"*) printf '%s\n' "$msg" ;;
    *) printf '[%s]  %s\n' "$task_id" "$msg" ;;
  esac
}

# Hardcoded defaults (ultimate fallbacks)
_WAVEMILL_DEFAULTS='{
  "linear": { "project": "" },
  "git": {
    "fetchTtlSeconds": 60
  },
  "mill": {
    "session": "",
    "maxParallel": 7,
    "pollSeconds": 10,
    "baseBranch": "main",
    "worktreeRoot": "worktrees",
    "agentCmd": "claude",
    "requireConfirm": true,
    "planningMode": "interactive",
    "maxRetries": 3,
    "retryDelay": 2,
    "setupCommand": "",
    "defaultMaxCostUsd": 25.00
  },
  "expand": {
    "maxSelect": 3,
    "maxDisplay": 9
  },
  "plan": {
    "maxDisplay": 9
  },
  "projectContext": {
    "compactionThresholdKb": 100,
    "recentWorkKeep": 25
  },
  "dashboard": {
    "verbosity": "info",
    "logToFile": true
  },
  "observer": {
    "enabled": false,
    "intervalSeconds": 120,
    "heartbeatStaleSeconds": 300,
    "maxLogLines": 240,
    "retention": {
      "maxSnapshots": 50
    }
  },
  "challenge": {
    "enabled": false,
    "rate": 0.10,
    "autoMergeWinner": false
  },
  "mergeQueue": {
    "enabled": true,
    "maxConcurrentCandidates": 2,
    "stuckTimeoutSeconds": 900,
    "conflictGroupingEnabled": true,
    "skipCooldownSeconds": 60
  }
}'

# Load layered config: defaults < ~/.wavemill/config.json < .wavemill-config.json
# < .wavemill-config.local.json < env vars
#
# Resolution order (later wins):
#   1. Hardcoded defaults (_WAVEMILL_DEFAULTS)
#   2. User-level config (~/.wavemill/config.json)
#   3. Per-repo config (.wavemill-config.json)
#   4. Per-developer overlay (.wavemill-config.local.json) — gitignored,
#      mirrors the loadWavemillConfig() overlay on the TypeScript side.
#   5. Environment variables (always win)
#
# Sets: SESSION, MAX_PARALLEL, POLL_SECONDS, BASE_BRANCH, WORKTREE_ROOT,
#        AGENT_CMD, REQUIRE_CONFIRM, PLANNING_MODE, MAX_RETRIES, RETRY_DELAY,
#        PROJECT_NAME, MAX_SELECT, MAX_DISPLAY, SETUP_CMD,
#        GIT_FETCH_TTL_SECONDS
#
# Args: $1 = repo directory (default: $PWD)
load_config() {
  local repo_dir="${1:-$PWD}"
  local user_config="$HOME/.wavemill/config.json"
  local repo_config="$repo_dir/.wavemill-config.json"
  local local_config="$repo_dir/.wavemill-config.local.json"

  # Read config files (empty object if missing)
  local user_json='{}'
  local repo_json='{}'
  local local_json='{}'
  if [[ -f "$user_config" ]]; then
    user_json=$(cat "$user_config") || user_json='{}'
  fi
  if [[ -f "$repo_config" ]]; then
    repo_json=$(cat "$repo_config") || repo_json='{}'
  fi
  if [[ -f "$local_config" ]]; then
    local_json=$(cat "$local_config") || local_json='{}'
  fi

  # Single jq call: deep-merge all layers, emit shell-safe variable assignments
  local shell_vars
  shell_vars=$(jq -n -r \
    --argjson defaults "$_WAVEMILL_DEFAULTS" \
    --argjson user "$user_json" \
    --argjson repo "$repo_json" \
    --argjson local "$local_json" \
    '
    ($defaults * $user * $repo * $local) as $c |
    [
      "_CFG_PROJECT=\($c.linear.project // "" | @sh)",
      "_CFG_GIT_FETCH_TTL_SECONDS=\($c.git.fetchTtlSeconds // 60)",
      "_CFG_SESSION=\($c.mill.session | @sh)",
      "_CFG_MAX_PARALLEL=\($c.mill.maxParallel)",
      "_CFG_POLL_SECONDS=\($c.mill.pollSeconds)",
      "_CFG_BASE_BRANCH=\($c.mill.baseBranch | @sh)",
      "_CFG_WORKTREE_ROOT=\($c.mill.worktreeRoot | @sh)",
      "_CFG_AGENT_CMD=\($c.mill.agentCmd | @sh)",
      "_CFG_REQUIRE_CONFIRM=\($c.mill.requireConfirm)",
      "_CFG_PLANNING_MODE=\($c.mill.planningMode | @sh)",
      "_CFG_MAX_RETRIES=\($c.mill.maxRetries)",
      "_CFG_RETRY_DELAY=\($c.mill.retryDelay)",
      "_CFG_MAX_SELECT=\($c.expand.maxSelect)",
      "_CFG_MAX_DISPLAY=\($c.expand.maxDisplay)",
      "_CFG_PLAN_MAX_DISPLAY=\($c.plan.maxDisplay)",
      "_CFG_PROJECT_CONTEXT_COMPACTION_THRESHOLD_KB=\($c.projectContext.compactionThresholdKb // 100)",
      "_CFG_PROJECT_CONTEXT_RECENT_WORK_KEEP=\($c.projectContext.recentWorkKeep // 25)",
      "_CFG_PLAN_RESEARCH=\($c.plan.research // false)",
      "_CFG_PLAN_MODEL=\($c.plan.model // "claude-opus-4-8" | @sh)",
      "_CFG_DASHBOARD_VERBOSITY=\($c.dashboard.verbosity // "info" | @sh)",
      "_CFG_DASHBOARD_LOG_TO_FILE=\(if ($c.dashboard | has("logToFile")) then $c.dashboard.logToFile else true end)",
      "_CFG_ENTER_ACTION=\((($c.taskSelection // {}) as $ts | if ($ts.enterAction // null) != null then $ts.enterAction elif ($ts | has("enterLaunchesWave")) then (if $ts.enterLaunchesWave then "wave" else "top-scored" end) else "none" end) | @sh)",
      "_CFG_CHALLENGE_ENABLED=\($c.challenge.enabled // false)",
      "_CFG_CHALLENGE_RATE=\($c.challenge.rate // 0.10)",
      "_CFG_CHALLENGE_AUTO_MERGE=\($c.challenge.autoMergeWinner // false)",
      "_CFG_INTEGRATION_MERGE_METHOD=\($c.integration.mergeMethod // "squash" | @sh)",
      "_CFG_INTEGRATION_DELETE_BRANCH_AFTER_MERGE=\($c.integration.deleteBranchAfterMerge | if . == null then true else . end)",
      "_CFG_MERGE_QUEUE_ENABLED=\($c.mergeQueue.enabled | if . == null then true else . end)",
      "_CFG_MERGE_QUEUE_MAX_CONCURRENT=\($c.mergeQueue.maxConcurrentCandidates // 2)",
      "_CFG_MERGE_QUEUE_STUCK_TIMEOUT_SECONDS=\($c.mergeQueue.stuckTimeoutSeconds // 900)",
      "_CFG_MERGE_QUEUE_CONFLICT_GROUPING_ENABLED=\($c.mergeQueue.conflictGroupingEnabled | if . == null then true else . end)",
      "_CFG_MERGE_QUEUE_SKIP_COOLDOWN_SECONDS=\($c.mergeQueue.skipCooldownSeconds // 60)",
      "_CFG_ROUTER_ENABLED=\($c.router.enabled | if . == null then true else . end)",
      "_CFG_AUTO_EVAL=\($c.autoEval | if . == null then true else . end)",
      "_CFG_SETUP_CMD=\($c.mill.setupCommand // "" | @sh)",
      "_CFG_DEFAULT_MAX_COST_USD=\(($c.mill.defaultMaxCostUsd // null) | if . == null then "" else tostring end | @sh)"
    ] | .[]
    '
  ) || {
    echo "Error: Failed to parse config files. Check JSON syntax in:" >&2
    [[ -f "$user_config" ]] && echo "  $user_config" >&2
    [[ -f "$repo_config" ]] && echo "  $repo_config" >&2
    [[ -f "$local_config" ]] && echo "  $local_config" >&2
    exit 1
  }

  eval "$shell_vars"

  # Apply env var overrides (env > repo config > user config > defaults)
  #
  # Project selection is special:
  # - LINEAR_PROJECT is the explicit override
  # - repo config should beat an ambient/exported PROJECT_NAME to avoid
  #   cross-repo leakage from prior shells or sessions
  # - legacy PROJECT_NAME is only used when no repo/user project is configured
  if [[ -n "${LINEAR_PROJECT:-}" ]]; then
    PROJECT_NAME="$LINEAR_PROJECT"
  elif [[ -n "$_CFG_PROJECT" ]]; then
    PROJECT_NAME="$_CFG_PROJECT"
  else
    PROJECT_NAME="${PROJECT_NAME:-}"
  fi

  # Session name: env var > config > repo-scoped default
  local _default_session
  _default_session="$(wavemill_default_session_name "$repo_dir")"
  if [[ -n "${SESSION:-}" ]]; then
    : # Explicit env var — keep it
  elif [[ -n "$_CFG_SESSION" ]]; then
    SESSION="$_CFG_SESSION"
  else
    SESSION="$_default_session"
  fi
  MAX_PARALLEL="${MAX_PARALLEL:-$_CFG_MAX_PARALLEL}"
  POLL_SECONDS="${POLL_SECONDS:-$_CFG_POLL_SECONDS}"
  GIT_FETCH_TTL_SECONDS="${GIT_FETCH_TTL_SECONDS:-$_CFG_GIT_FETCH_TTL_SECONDS}"
  BASE_BRANCH="${BASE_BRANCH:-$_CFG_BASE_BRANCH}"
  AGENT_CMD="${AGENT_CMD:-$_CFG_AGENT_CMD}"
  REQUIRE_CONFIRM="${REQUIRE_CONFIRM:-$_CFG_REQUIRE_CONFIRM}"
  PLANNING_MODE="${PLANNING_MODE:-$_CFG_PLANNING_MODE}"
  MAX_RETRIES="${MAX_RETRIES:-$_CFG_MAX_RETRIES}"
  RETRY_DELAY="${RETRY_DELAY:-$_CFG_RETRY_DELAY}"
  MAX_SELECT="${MAX_SELECT:-$_CFG_MAX_SELECT}"
  MAX_DISPLAY="${MAX_DISPLAY:-$_CFG_MAX_DISPLAY}"
  PLAN_MAX_DISPLAY="${PLAN_MAX_DISPLAY:-$_CFG_PLAN_MAX_DISPLAY}"
  PROJECT_CONTEXT_COMPACTION_THRESHOLD_KB="${PROJECT_CONTEXT_COMPACTION_THRESHOLD_KB:-$_CFG_PROJECT_CONTEXT_COMPACTION_THRESHOLD_KB}"
  PROJECT_CONTEXT_RECENT_WORK_KEEP="${PROJECT_CONTEXT_RECENT_WORK_KEEP:-$_CFG_PROJECT_CONTEXT_RECENT_WORK_KEEP}"
  PLAN_RESEARCH="${PLAN_RESEARCH:-$_CFG_PLAN_RESEARCH}"
  PLAN_MODEL="${PLAN_MODEL:-$_CFG_PLAN_MODEL}"
  DASHBOARD_VERBOSITY="${DASHBOARD_VERBOSITY:-$_CFG_DASHBOARD_VERBOSITY}"
  DASHBOARD_LOG_TO_FILE="${DASHBOARD_LOG_TO_FILE:-$_CFG_DASHBOARD_LOG_TO_FILE}"
  # What a bare Enter does at the task picker: none (default), wave, or
  # top-scored. The legacy taskSelection.enterLaunchesWave maps true -> wave,
  # false -> top-scored; ENTER_LAUNCHES_WAVE is kept as a derived alias.
  ENTER_ACTION="${ENTER_ACTION:-$_CFG_ENTER_ACTION}"
  case "$ENTER_ACTION" in none|wave|top-scored) ;; *) ENTER_ACTION="none" ;; esac
  if [[ "$ENTER_ACTION" == "wave" ]]; then ENTER_LAUNCHES_WAVE="true"; else ENTER_LAUNCHES_WAVE="false"; fi
  CHALLENGE_ENABLED="${CHALLENGE_ENABLED:-$_CFG_CHALLENGE_ENABLED}"
  CHALLENGE_RATE="${CHALLENGE_RATE:-$_CFG_CHALLENGE_RATE}"
  CHALLENGE_MODELS_JSON="${CHALLENGE_MODELS_JSON:-null}"
  CHALLENGE_COMPARISON_MODEL="${CHALLENGE_COMPARISON_MODEL:-claude-opus-4-8}"
  CHALLENGE_AUTO_MERGE="${CHALLENGE_AUTO_MERGE:-$_CFG_CHALLENGE_AUTO_MERGE}"
  INTEGRATION_MERGE_METHOD="${INTEGRATION_MERGE_METHOD:-$_CFG_INTEGRATION_MERGE_METHOD}"
  INTEGRATION_DELETE_BRANCH_AFTER_MERGE="${INTEGRATION_DELETE_BRANCH_AFTER_MERGE:-$_CFG_INTEGRATION_DELETE_BRANCH_AFTER_MERGE}"
  MERGE_QUEUE_ENABLED="${MERGE_QUEUE_ENABLED:-$_CFG_MERGE_QUEUE_ENABLED}"
  MERGE_QUEUE_MAX_CONCURRENT="${MERGE_QUEUE_MAX_CONCURRENT:-$_CFG_MERGE_QUEUE_MAX_CONCURRENT}"
  MERGE_QUEUE_STUCK_TIMEOUT_SECONDS="${MERGE_QUEUE_STUCK_TIMEOUT_SECONDS:-$_CFG_MERGE_QUEUE_STUCK_TIMEOUT_SECONDS}"
  MERGE_QUEUE_CONFLICT_GROUPING_ENABLED="${MERGE_QUEUE_CONFLICT_GROUPING_ENABLED:-$_CFG_MERGE_QUEUE_CONFLICT_GROUPING_ENABLED}"
  MERGE_QUEUE_SKIP_COOLDOWN_SECONDS="${MERGE_QUEUE_SKIP_COOLDOWN_SECONDS:-$_CFG_MERGE_QUEUE_SKIP_COOLDOWN_SECONDS}"
  ROUTER_ENABLED="${ROUTER_ENABLED:-$_CFG_ROUTER_ENABLED}"
  ROUTER_DEFAULT_MODEL="${ROUTER_DEFAULT_MODEL:-}"
  AUTO_EVAL="${AUTO_EVAL:-$_CFG_AUTO_EVAL}"
  SETUP_CMD="${SETUP_CMD:-$_CFG_SETUP_CMD}"
  DEFAULT_MAX_COST_USD="${DEFAULT_MAX_COST_USD:-$_CFG_DEFAULT_MAX_COST_USD}"

  # Warn and reset any unknown or legacy planningMode (e.g. auto-low-risk from pre-HOK-3688).
  if [[ "$PLANNING_MODE" != "interactive" && "$PLANNING_MODE" != "auto" ]]; then
    echo "Warning: planningMode='$PLANNING_MODE' is no longer supported; forcing interactive planning." >&2
    PLANNING_MODE="interactive"
  fi

  # WORKTREE_ROOT: resolve relative paths against repo_dir
  local wt_raw="${WORKTREE_ROOT:-$_CFG_WORKTREE_ROOT}"
  if [[ "$wt_raw" != /* ]]; then
    WORKTREE_ROOT="$repo_dir/$wt_raw"
  else
    WORKTREE_ROOT="$wt_raw"
  fi

  # Export for child processes (orchestrator, monitor, agents)
  export SESSION MAX_PARALLEL POLL_SECONDS BASE_BRANCH WORKTREE_ROOT
  export GIT_FETCH_TTL_SECONDS
  export AGENT_CMD REQUIRE_CONFIRM PLANNING_MODE MAX_RETRIES RETRY_DELAY
  export PROJECT_NAME MAX_SELECT MAX_DISPLAY PLAN_MAX_DISPLAY PLAN_RESEARCH PLAN_MODEL
  export PROJECT_CONTEXT_COMPACTION_THRESHOLD_KB PROJECT_CONTEXT_RECENT_WORK_KEEP
  export DASHBOARD_VERBOSITY DASHBOARD_LOG_TO_FILE
  export ENTER_ACTION ENTER_LAUNCHES_WAVE
  export CHALLENGE_ENABLED CHALLENGE_RATE CHALLENGE_MODELS_JSON
  export CHALLENGE_COMPARISON_MODEL CHALLENGE_AUTO_MERGE
  export INTEGRATION_MERGE_METHOD INTEGRATION_DELETE_BRANCH_AFTER_MERGE
  export MERGE_QUEUE_ENABLED MERGE_QUEUE_MAX_CONCURRENT
  export MERGE_QUEUE_STUCK_TIMEOUT_SECONDS MERGE_QUEUE_CONFLICT_GROUPING_ENABLED
  export MERGE_QUEUE_SKIP_COOLDOWN_SECONDS
  export ROUTER_ENABLED ROUTER_DEFAULT_MODEL AUTO_EVAL SETUP_CMD DEFAULT_MAX_COST_USD

  # Clean up temp variables
  unset _CFG_PROJECT _CFG_GIT_FETCH_TTL_SECONDS _CFG_SESSION _CFG_MAX_PARALLEL _CFG_POLL_SECONDS
  unset _CFG_BASE_BRANCH _CFG_WORKTREE_ROOT _CFG_AGENT_CMD _CFG_REQUIRE_CONFIRM
  unset _CFG_PLANNING_MODE _CFG_MAX_RETRIES _CFG_RETRY_DELAY _CFG_MAX_SELECT _CFG_MAX_DISPLAY
  unset _CFG_PLAN_MAX_DISPLAY _CFG_PLAN_RESEARCH _CFG_PLAN_MODEL
  unset _CFG_PROJECT_CONTEXT_COMPACTION_THRESHOLD_KB _CFG_PROJECT_CONTEXT_RECENT_WORK_KEEP
  unset _CFG_DASHBOARD_VERBOSITY _CFG_DASHBOARD_LOG_TO_FILE _CFG_ENTER_ACTION
  unset _CFG_CHALLENGE_ENABLED _CFG_CHALLENGE_RATE _CFG_CHALLENGE_AUTO_MERGE
  unset _CFG_INTEGRATION_MERGE_METHOD _CFG_INTEGRATION_DELETE_BRANCH_AFTER_MERGE
  unset _CFG_MERGE_QUEUE_ENABLED _CFG_MERGE_QUEUE_MAX_CONCURRENT
  unset _CFG_MERGE_QUEUE_STUCK_TIMEOUT_SECONDS _CFG_MERGE_QUEUE_CONFLICT_GROUPING_ENABLED
  unset _CFG_MERGE_QUEUE_SKIP_COOLDOWN_SECONDS
  unset _CFG_ROUTER_ENABLED _CFG_AUTO_EVAL _CFG_SETUP_CMD _CFG_DEFAULT_MAX_COST_USD

  # Sentinel so downstream scripts can skip re-loading
  _WAVEMILL_CONFIG_LOADED=1
}

wavemill_config_annotation() {
  local path="${1:-}"
  local value="${2:-}"

  printf ' (%s=%s)' "$path" "$value"
}

BACKLOG_BUDGET_WARNED=false

wavemill_backlog_compute_budget() {
  local session="${1:-}"
  local window_pane="${2:-}"
  local config_file="${3:-}"
  local budget=""

  if [[ -n "$config_file" && -f "$config_file" ]]; then
    budget="$(jq -r '.backlog.maxLines // empty' "$config_file" 2>/dev/null || true)"
  elif [[ -n "${REPO_DIR:-}" ]]; then
    budget="$(wavemill_load_config "$REPO_DIR" | jq -r '.backlog.maxLines // empty' 2>/dev/null || true)"
  fi

  if [[ "$budget" =~ ^[0-9]+$ ]] && (( budget >= 10 && budget <= 200 )); then
    printf '%s\n' "$budget"
    return 0
  fi

  local pane_height=""
  if [[ -n "$session" && -n "$window_pane" ]]; then
    pane_height="$(tmux display-message -t "=$session:$window_pane" -p "#{pane_height}" 2>/dev/null || true)"
  fi

  if [[ "$pane_height" =~ ^[0-9]+$ ]]; then
    # The grouped renderer receives only the task-list body budget. The mill
    # pane frame adds "Next tasks:", a blank separator, and a long prompt that
    # commonly wraps, so reserve enough rows for that fixed chrome.
    budget=$((pane_height - 8))
    (( budget < 10 )) && budget=10
    printf '%s\n' "$budget"
    return 0
  fi

  if [[ "${BACKLOG_BUDGET_WARNED:-false}" != "true" ]]; then
    log_warn "Backlog pane height unavailable; using fallback budget 20"
    BACKLOG_BUDGET_WARNED=true
  fi
  printf '20\n'
  return 0
}

ready_debug_log_file() {
  local session="${SESSION:-${WAVEMILL_SESSION:-wavemill}}"
  local sanitized="${session//[^[:alnum:]._-]/-}"

  if [[ -z "$sanitized" ]]; then
    sanitized="wavemill"
  fi

  if (( ${#sanitized} > 40 )); then
    local session_hash
    session_hash="$(printf '%s' "$sanitized" | cksum | awk '{print $1}')"
    sanitized="${sanitized:0:28}-${session_hash}"
  fi

  printf '/tmp/wavemill-%s-ready-debug.jsonl\n' "$sanitized"
}

summarize_ready_result() {
  local payload="${1-}"
  local summary max_len=72 total_count failed_count other_count
  local failed_json item name detail
  local failed_parts=()

  if [[ -z "$payload" ]] || ! command -v jq >/dev/null 2>&1; then
    printf '%s\n' "(summary unavailable)"
    return 0
  fi

  total_count="$(printf '%s' "$payload" | jq -r '.checks | if type == "array" then length else 0 end' 2>/dev/null || printf '0')"
  failed_json="$(printf '%s' "$payload" | jq -c '[.checks[]? | select(.status == "fail")]' 2>/dev/null || printf '[]')"
  failed_count="$(printf '%s' "$failed_json" | jq -r 'length' 2>/dev/null || printf '0')"

  if [[ ! "$total_count" =~ ^[0-9]+$ ]] || [[ ! "$failed_count" =~ ^[0-9]+$ ]]; then
    printf '%s\n' "(summary unavailable)"
    return 0
  fi

  other_count=$(( total_count - failed_count ))
  while IFS= read -r item; do
    [[ -n "$item" ]] || continue
    name="$(printf '%s' "$item" | jq -r '.name // "unknown-check"' 2>/dev/null || printf 'unknown-check')"
    detail="$(printf '%s' "$item" | jq -r '
      (.details // null) as $details
      | if ($details | type) == "object" and (($details.failedChecks? | type) == "array") then
          ($details.failedChecks | length) as $count | ($count | tostring) + " check" + (if $count == 1 then "" else "s" end)
        elif ($details | type) == "array" then
          ($details | length) as $count | ($count | tostring) + " file" + (if $count == 1 then "" else "s" end)
        elif ($details | type) == "object" and (($details.files? | type) == "array") then
          ($details.files | length) as $count | ($count | tostring) + " file" + (if $count == 1 then "" else "s" end)
        elif ($details | type) == "object" and (($details.paths? | type) == "array") then
          ($details.paths | length) as $count | ($count | tostring) + " file" + (if $count == 1 then "" else "s" end)
        elif ($details | type) == "object" and ($details | length) > 0 then
          ($details | length) as $count | ($count | tostring) + " detail" + (if $count == 1 then "" else "s" end)
        else
          ""
        end
    ' 2>/dev/null || printf '')"
    if [[ -n "$detail" ]]; then
      failed_parts+=("$name: $detail")
    else
      failed_parts+=("$name")
    fi
  done < <(printf '%s' "$failed_json" | jq -c '.[]' 2>/dev/null)

  if (( failed_count == 0 )); then
    summary="0 failed, $other_count passed/skipped"
  else
    local failed_preview preview_limit
    preview_limit=$failed_count
    if (( preview_limit > 2 )); then
      preview_limit=2
    fi
    failed_preview="$(printf '%s, ' "${failed_parts[@]:0:preview_limit}")"
    failed_preview="${failed_preview%, }"
    summary="$failed_count failed ($failed_preview"
    if (( failed_count > 2 )); then
      summary+=", +$(( failed_count - 2 )) more"
    fi
    summary+="), $other_count passed/skipped"
  fi

  if [[ -z "$summary" ]]; then
    summary="(summary unavailable)"
  elif (( ${#summary} > max_len )); then
    summary="${summary:0:$(( max_len - 3 ))}..."
  fi

  printf '%s\n' "$summary"
}

log_debug_json() {
  local category="${1:-debug}"
  local payload="${2-}"
  local target ts record

  [[ -n "$payload" ]] || return 0
  command -v jq >/dev/null 2>&1 || return 0

  target="$(ready_debug_log_file)"
  ts="$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
  mkdir -p "$(dirname "$target")" 2>/dev/null || true

  if record="$(
    printf '%s' "$payload" | jq -c --arg ts "$ts" --arg category "$category" \
      '{ts: $ts, category: $category, payload: .}' 2>/dev/null
  )"; then
    printf '%s\n' "$record" >> "$target" 2>/dev/null || true
    return 0
  fi

  if record="$(
    jq -cn --arg ts "$ts" --arg category "$category" --arg raw "$payload" \
      '{ts: $ts, category: $category, raw: $raw, error: "non_json"}' 2>/dev/null
  )"; then
    printf '%s\n' "$record" >> "$target" 2>/dev/null || true
  fi

  return 0
}

wavemill_fetch_base_branch() {
  local base_branch="${1:-}"
  shift || true

  local force_fetch="false"
  while (( $# > 0 )); do
    case "$1" in
      --force)
        force_fetch="true"
        ;;
      *)
        return 1
        ;;
    esac
    shift
  done

  [[ -n "$base_branch" ]] || return 1

  local ttl="${GIT_FETCH_TTL_SECONDS:-60}"
  if [[ ! "$ttl" =~ ^[0-9]+$ ]]; then
    ttl=60
  fi

  local now last_fetch_at
  now="$(date +%s)"

  if [[ "$force_fetch" != "true" ]] && (( ttl > 0 )) && [[ -r "${STATE_FILE:-}" ]] && [[ -s "${STATE_FILE:-}" ]]; then
    if last_fetch_at=$(jq -r --arg branch "$base_branch" '.baseBranchFetchCache[$branch].last_fetch_at // empty' "$STATE_FILE" 2>/dev/null); then
      if [[ "$last_fetch_at" =~ ^[0-9]+$ ]] && (( now - last_fetch_at < ttl )); then
        return 0
      fi
    fi
  fi

  local remote_timeout fetch_rc=0
  remote_timeout="$(wavemill_git_remote_timeout_seconds)"
  wavemill_git_remote_with_timeout "$remote_timeout" -C "$REPO_DIR" fetch origin \
    "+refs/heads/${base_branch}:refs/remotes/origin/${base_branch}" || fetch_rc=$?
  if (( fetch_rc != 0 )); then
    # allow-base-merge: log message naming the failed command, not an agent instruction
    wavemill_warn "git fetch origin $base_branch failed for repo=$REPO_DIR timeout=${remote_timeout}s exit=$fetch_rc; continuing without refreshing base-branch cache"
    return "$fetch_rc"
  fi

  if [[ -n "${STATE_FILE:-}" ]]; then
    mkdir -p "$(dirname "$STATE_FILE")" 2>/dev/null || true
    if [[ ! -s "$STATE_FILE" ]]; then
      printf '{"tasks":{}}\n' > "$STATE_FILE" 2>/dev/null || true
    fi
    # Through state_mutate (lock + write guard), never a private jq > mv.
    state_mutate "$STATE_FILE" \
      '.baseBranchFetchCache = (.baseBranchFetchCache // {})
       | .baseBranchFetchCache[$branch] = ((.baseBranchFetchCache[$branch] // {}) + {last_fetch_at: $fetchedAt})' \
      --arg branch "$base_branch" --argjson fetchedAt "$now" 2>/dev/null || true
  fi
}

wavemill_base_ref_checked_refs() {
  local base_branch="${1:-}"
  shift || true
  local prefer_local="false"
  while (( $# > 0 )); do
    case "$1" in
      --prefer-local)
        prefer_local="true"
        ;;
      *)
        return 1
        ;;
    esac
    shift
  done
  [[ -n "$base_branch" ]] || return 1

  local upstream
  upstream="$(git -C "${REPO_DIR:-$PWD}" rev-parse --abbrev-ref --symbolic-full-name "refs/heads/$base_branch@{upstream}" 2>/dev/null || true)"

  if [[ "$prefer_local" == "true" ]]; then
    printf 'refs/heads/%s\n' "$base_branch"
    printf 'refs/remotes/origin/%s\n' "$base_branch"
    if [[ -n "$upstream" && "$upstream" != "origin/$base_branch" ]]; then
      printf 'refs/remotes/%s\n' "$upstream"
    fi
  else
    printf 'refs/remotes/origin/%s\n' "$base_branch"
    if [[ -n "$upstream" && "$upstream" != "origin/$base_branch" ]]; then
      printf 'refs/remotes/%s\n' "$upstream"
    fi
    printf 'refs/heads/%s\n' "$base_branch"
  fi
}

wavemill_resolve_base_ref() {
  local base_branch="${1:-}"
  shift || true
  local prefer_local_args=()
  while (( $# > 0 )); do
    case "$1" in
      --prefer-local)
        prefer_local_args+=("--prefer-local")
        ;;
      *)
        return 1
        ;;
    esac
    shift
  done
  [[ -n "$base_branch" ]] || return 1

  local ref
  while IFS= read -r ref; do
    [[ -n "$ref" ]] || continue
    if git -C "${REPO_DIR:-$PWD}" show-ref --verify --quiet "$ref"; then
      printf '%s\n' "$ref"
      return 0
    fi
  done < <(wavemill_base_ref_checked_refs "$base_branch" "${prefer_local_args[@]}")

  return 1
}

# Return the reference to use for base-relative comparisons on the monitor tick.
# Prefers origin/<b> when it exists (defense against a stale local checkout).
# Pass-through rules:
#   - inputs starting with "origin/", "refs/", or a 40-hex SHA are returned unchanged
#   - otherwise return "origin/<b>" when refs/remotes/origin/<b> verifies,
#     falling back to the bare name
# This never fetches; callers relying on freshness must fetch first.
wavemill_base_compare_ref() {
  local input="${1:-}"
  [[ -n "$input" ]] || return 1

  if [[ "$input" == origin/* ]] || [[ "$input" == refs/* ]] \
    || [[ "$input" =~ ^[0-9a-fA-F]{40}$ ]]; then
    printf '%s\n' "$input"
    return 0
  fi

  if git -C "${REPO_DIR:-$PWD}" show-ref --verify --quiet "refs/remotes/origin/${input}"; then
    printf 'origin/%s\n' "$input"
    return 0
  fi
  printf '%s\n' "$input"
}

# Compute local-vs-origin staleness JSON for a base branch. Best-effort: any git
# failure yields {}. When fetch succeeded and local is strictly behind origin
# (behind>0, ahead=0) and we are not in dry-run, fast-forward it: (HOK-3749)
# `git merge --ff-only` when the checkout is the wavemill install itself, so the
# mill starts on the code it merges into; a compare-and-swap update-ref when no
# worktree has the branch checked out. Git refuses the merge when it would
# overwrite local edits; the gap then stays and I11-mill-code-behind-base
# (state-invariants.ts) reports it. A checkout anywhere else is never touched.
# Emits fields: resolvedSha (of resolvedRef), originSha, localSha,
# localBehindOrigin, localAheadOfOrigin, localCheckedOut, localCheckoutPath,
# localFastForwarded.
wavemill_base_ref_local_staleness_json() {
  local base_branch="${1:-}"
  local fetch_ok="${2:-false}"
  local resolved_ref="${3:-}"
  local repo="${REPO_DIR:-$PWD}"
  command -v jq >/dev/null 2>&1 || { printf '{}\n'; return 0; }
  [[ -n "$base_branch" ]] || { printf '{}\n'; return 0; }

  local local_sha="" origin_sha="" resolved_sha=""
  local behind="" ahead="" checked_out="false" checkout_path=""
  local fast_forwarded="false"

  if [[ -n "$resolved_ref" ]]; then
    resolved_sha="$(git -C "$repo" rev-parse --verify "${resolved_ref}^{commit}" 2>/dev/null || true)"
  fi
  local_sha="$(git -C "$repo" rev-parse --verify "refs/heads/${base_branch}^{commit}" 2>/dev/null || true)"
  origin_sha="$(git -C "$repo" rev-parse --verify "refs/remotes/origin/${base_branch}^{commit}" 2>/dev/null || true)"

  if [[ -n "$local_sha" && -n "$origin_sha" ]]; then
    local counts
    counts="$(git -C "$repo" rev-list --left-right --count "refs/heads/${base_branch}...refs/remotes/origin/${base_branch}" 2>/dev/null || true)"
    if [[ -n "$counts" ]]; then
      # left is ahead-of-origin, right is behind-origin
      ahead="${counts%%[[:space:]]*}"
      behind="${counts##*[[:space:]]}"
      [[ "$ahead" =~ ^[0-9]+$ ]] || ahead=""
      [[ "$behind" =~ ^[0-9]+$ ]] || behind=""
    fi
  fi

  if [[ -n "$local_sha" ]]; then
    local wt_out
    wt_out="$(git -C "$repo" worktree list --porcelain 2>/dev/null || true)"
    if [[ -n "$wt_out" ]]; then
      # Parse porcelain: worktree <path> ... branch refs/heads/<name>
      local current_wt="" wt_line
      while IFS= read -r wt_line; do
        case "$wt_line" in
          "worktree "*)
            current_wt="${wt_line#worktree }"
            ;;
          "branch refs/heads/${base_branch}")
            checked_out="true"
            checkout_path="$current_wt"
            break
            ;;
        esac
      done <<< "$wt_out"
    fi
  fi

  local dry_run="false"
  if [[ "${WAVEMILL_DRY_RUN:-}" == "1" || "${DRY_RUN:-}" == "true" ]]; then
    dry_run="true"
  fi

  if [[ "$fetch_ok" == "true" \
    && "$dry_run" != "true" \
    && -n "$local_sha" && -n "$origin_sha" \
    && "$local_sha" != "$origin_sha" \
    && "$behind" =~ ^[1-9][0-9]*$ \
    && "$ahead" == "0" ]]; then
    if [[ "$checked_out" == "true" && -n "$checkout_path" && -n "${WAVEMILL_INSTALL_DIR:-}" ]] \
      && [[ "$(cd "$checkout_path" 2>/dev/null && pwd -P)" == "$(cd "$WAVEMILL_INSTALL_DIR" 2>/dev/null && pwd -P)" ]]; then
      # HOK-3749: install-checkout ff (not a task-branch base integration, so
      # this is not covered by updateBranchWithBase / HOK-3385).
      # allow-mill-code-currency: HOK-3749 install-checkout fast-forward; not a task-branch base integration
      # allow-base-merge: HOK-3749 install-checkout fast-forward; not a task-branch base integration
      if git -C "$checkout_path" merge --ff-only --quiet "origin/${base_branch}" >/dev/null 2>&1; then
        fast_forwarded="true"
        local_sha="$origin_sha"
        behind="0"
      fi
    elif [[ "$checked_out" != "true" ]]; then
      # Not checked out: use compare-and-swap update-ref
      if git -C "$repo" update-ref "refs/heads/${base_branch}" "$origin_sha" "$local_sha" 2>/dev/null; then
        fast_forwarded="true"
        local_sha="$origin_sha"
        behind="0"
      fi
    fi
  fi

  jq -cn \
    --arg resolvedSha "$resolved_sha" \
    --arg originSha "$origin_sha" \
    --arg localSha "$local_sha" \
    --arg behind "$behind" \
    --arg ahead "$ahead" \
    --arg checkedOut "$checked_out" \
    --arg checkoutPath "$checkout_path" \
    --arg fastForwarded "$fast_forwarded" \
    '{}
    + (if $resolvedSha == "" then {} else {resolvedSha: $resolvedSha} end)
    + (if $originSha == "" then {} else {originSha: $originSha} end)
    + (if $localSha == "" then {} else {localSha: $localSha} end)
    + (if $behind == "" then {} else {localBehindOrigin: ($behind | tonumber)} end)
    + (if $ahead == "" then {} else {localAheadOfOrigin: ($ahead | tonumber)} end)
    + {localCheckedOut: ($checkedOut == "true")}
    + (if $checkoutPath == "" then {} else {localCheckoutPath: $checkoutPath} end)
    + {localFastForwarded: ($fastForwarded == "true")}'
}

# HOK-3749: the one mill-code fact. Records the install HEAD this run started
# on as .millCodeSha on the run record, beside .runEpoch; tasks join it via
# lifecycle.launchContract.runEpoch. I11-mill-code-behind-base
# (state-invariants.ts) is its only evaluator. wavemill-mill.sh calls it once,
# after the base preflight (which may fast-forward the install) and before the
# monitor copy.
wavemill_record_mill_code_sha() {
  local state_file="${1:-${STATE_FILE:-}}" mill_code_sha
  [[ -n "$state_file" && -f "$state_file" ]] || return 0
  mill_code_sha="$(git -C "$WAVEMILL_INSTALL_DIR" rev-parse --verify -q HEAD 2>/dev/null || true)"
  [[ -n "$mill_code_sha" ]] || return 0
  state_mutate "$state_file" \
    '.millCodeSha = $millCodeSha | .updated = (now | todateiso8601)' \
    --arg millCodeSha "$mill_code_sha" >/dev/null 2>&1 || true
}

# The one startup report of the base-ref preflight (HOK-3749): a single
# provenance line, e.g. `Base auto/integration → refs/remotes/origin/... @ abc1234
# (local auto/integration: 3 behind, fast-forwarded)`. It reports and decides
# nothing; a mill left behind its base is I11-mill-code-behind-base's to raise.
# Usage: wavemill_base_ref_report <preflight-json> <branch-name>
wavemill_base_ref_report() {
  local json="${1:-}" branch="${2:-base}"
  [[ -n "$json" ]] || json='{}'
  printf '%s' "$json" | jq -r --arg branch "$branch" '
    "Base " + $branch + " → " + (.resolvedSha // "?" | "refs/remotes/origin/" + $branch)
    + (if (.resolvedSha // "") != "" then " @ \(.resolvedSha[0:7])" else "" end)
    + (if (.localBehindOrigin // 0) > 0 or .localFastForwarded == true then
        " (local " + $branch + ": "
        + (if (.localAheadOfOrigin // 0) > 0 then "diverged, ahead \(.localAheadOfOrigin), " else "" end)
        + (if .localFastForwarded == true then "fast-forwarded" else "\(.localBehindOrigin) behind" end)
        + ")"
      else "" end)
    + (if .fetchDegraded == true then " [fetchDegraded: base fetch failed, using local ref]" else "" end)
  ' 2>/dev/null || printf 'Base ref preflight: unreadable report\n'
}

wavemill_default_remote_branch() {
  local repo_dir="${REPO_DIR:-$PWD}"
  local target

  target="$(git -C "$repo_dir" symbolic-ref -q --short refs/remotes/origin/HEAD 2>/dev/null || true)"
  if [[ -n "$target" ]]; then
    printf '%s\n' "$target"
    return 0
  fi

  if git -C "$repo_dir" show-ref --verify --quiet refs/remotes/origin/main; then
    printf '%s\n' "origin/main"
    return 0
  fi

  return 1
}

wavemill_base_ref_preflight() {
  local base_branch="${1:-}"
  shift || true

  local force_fetch="false"
  local json_out=""
  while (( $# > 0 )); do
    case "$1" in
      --force-fetch)
        force_fetch="true"
        ;;
      --json-out)
        json_out="${2:-}"
        shift
        ;;
      *)
        return 1
        ;;
    esac
    shift
  done

  [[ -n "$base_branch" ]] || return 1
  command -v jq >/dev/null 2>&1 || return 1

  local fetch_rc=0 fetch_attempted=true fetch_degraded=false resolved_ref="" reason="ok" status="ok" default_branch=""
  if [[ "${WAVEMILL_DRY_RUN:-}" == "1" || "${DRY_RUN:-}" == "true" ]]; then
    fetch_attempted=false
  elif [[ "$force_fetch" == "true" ]]; then
    wavemill_fetch_base_branch "$base_branch" --force || fetch_rc=$?
  else
    wavemill_fetch_base_branch "$base_branch" || fetch_rc=$?
  fi

  local resolve_args=()
  local fetch_ok="true"
  if [[ "$fetch_attempted" == "true" && "$fetch_rc" -ne 0 ]]; then
    resolve_args+=(--prefer-local)
    fetch_ok="false"
  fi

  if resolved_ref="$(wavemill_resolve_base_ref "$base_branch" "${resolve_args[@]}" 2>/dev/null)"; then
    status="ok"
    reason="ok"
    if [[ "$fetch_attempted" == "true" && "$fetch_rc" -ne 0 ]]; then
      fetch_degraded=true
      wavemill_warn "Base fetch for $base_branch failed (exit $fetch_rc); falling back to $resolved_ref (fetchDegraded)"
    fi
  else
    status="failed"
    if [[ "$fetch_attempted" == "true" && "$fetch_rc" -ne 0 ]]; then
      reason="base_ref_fetch_failed"
    else
      reason="base_ref_unavailable"
    fi
  fi

  default_branch="$(wavemill_default_remote_branch 2>/dev/null || true)"

  local checked_refs_json
  checked_refs_json="$(wavemill_base_ref_checked_refs "$base_branch" "${resolve_args[@]}" | jq -R . | jq -sc .)"

  local staleness_json="{}"
  if [[ -n "$resolved_ref" ]]; then
    staleness_json="$(wavemill_base_ref_local_staleness_json "$base_branch" "$fetch_ok" "$resolved_ref" 2>/dev/null)"
    [[ -n "$staleness_json" ]] || staleness_json="{}"
  fi

  local payload
  payload="$(jq -cn \
    --arg status "$status" \
    --arg reason "$reason" \
    --arg configuredBranch "$base_branch" \
    --arg resolvedRef "$resolved_ref" \
    --arg defaultBranch "$default_branch" \
    --argjson fetchExit "$fetch_rc" \
    --argjson fetchAttempted "$fetch_attempted" \
    --argjson fetchDegraded "$fetch_degraded" \
    --argjson checkedRefs "$checked_refs_json" \
    --argjson staleness "$staleness_json" \
    '{
      status: $status,
      reason: $reason,
      configuredBranch: $configuredBranch,
      checkedRefs: $checkedRefs,
      fetchAttempted: $fetchAttempted,
      fetchExit: $fetchExit,
      fetchDegraded: $fetchDegraded
    }
    + (if $resolvedRef == "" then {} else {resolvedRef: $resolvedRef} end)
    + (if $defaultBranch == "" then {} else {defaultBranch: $defaultBranch} end)
    + $staleness')"

  if [[ -n "$json_out" ]]; then
    mkdir -p "$(dirname "$json_out")" 2>/dev/null || true
    printf '%s\n' "$payload" > "$json_out"
  else
    printf '%s\n' "$payload"
  fi

  [[ "$status" == "ok" ]]
}

wavemill_format_base_ref_preflight_failure() {
  local preflight_json="${1:-}"
  [[ -n "$preflight_json" ]] || return 1
  command -v jq >/dev/null 2>&1 || return 1

  local branch checked default_branch reason
  branch="$(printf '%s' "$preflight_json" | jq -r '.configuredBranch // "unknown"')"
  checked="$(printf '%s' "$preflight_json" | jq -r '.checkedRefs | join(" and ")')"
  default_branch="$(printf '%s' "$preflight_json" | jq -r '.defaultBranch // empty')"
  reason="$(printf '%s' "$preflight_json" | jq -r '.reason // "base_ref_unavailable"')"

  if [[ "$reason" == "base_ref_fetch_failed" ]]; then
    printf 'Wavemill cannot start: configured base branch "%s" could not be fetched or resolved.\n' "$branch"
  else
    printf 'Wavemill cannot start: configured base branch "%s" is unavailable.\n' "$branch"
  fi
  printf 'Checked: %s.\n' "$checked"
  if [[ -n "$default_branch" ]]; then
    printf 'Available default branch: %s.\n' "$default_branch"
  fi
  printf 'Update .wavemill-config.json (mill.baseBranch / integration.integrationBranch), create the branch, or rerun with BASE_BRANCH=main.\n'
  printf 'No worktrees or agents were started.\n'
}

wavemill_record_startup_terminal_reason() {
  local reason="${1:-startup_failed}" preflight_json="${2:-{}}" cleanup_status="${3:-not_attempted}"
  command -v jq >/dev/null 2>&1 || return 0

  local log_dir="${MILL_LOG_DIR:-}"
  if [[ -z "$log_dir" && -n "${REPO_DIR:-}" ]]; then
    log_dir="$REPO_DIR/.wavemill/logs"
  fi
  [[ -n "$log_dir" ]] || return 0
  mkdir -p "$log_dir" 2>/dev/null || true

  local record
  record="$(printf '%s' "$preflight_json" | jq -c \
    --arg event "startup_terminal" \
    --arg reason "$reason" \
    --arg session "${SESSION:-}" \
    --arg repoDir "${REPO_DIR:-}" \
    --arg cleanupStatus "$cleanup_status" \
    '. as $p | {
      event: $event,
      reason: $reason,
      configuredBranch: ($p.configuredBranch // null),
      checkedRefs: ($p.checkedRefs // []),
      resolvedRef: ($p.resolvedRef // null),
      resolvedSha: ($p.resolvedSha // null),
      fetchDegraded: ($p.fetchDegraded // false),
      localBehindOrigin: ($p.localBehindOrigin // null),
      localAheadOfOrigin: ($p.localAheadOfOrigin // null),
      localFastForwarded: ($p.localFastForwarded // false),
      localCheckedOut: ($p.localCheckedOut // false),
      session: $session,
      repoDir: $repoDir,
      cleanupStatus: $cleanupStatus
    }' 2>/dev/null)" || return 0

  printf '%s\n' "$record" >> "$log_dir/startup-terminal.jsonl" 2>/dev/null || true
}

wavemill_cleanup_launch_attempt() {
  local cleanup_status="ok"
  local session="${SESSION:-}"
  local repo_dir="${REPO_DIR:-}"
  local launch_plan_file="${LAUNCH_PLAN_FILE:-${PLAN_FILE:-}}"
  local status_log_file="${STATUS_LOG_FILE:-}"
  local launched_issues_file="${LAUNCHED_ISSUES_FILE:-}"
  local monitor_script="${MONITOR_SCRIPT:-}"
  local monitor_env="${MONITOR_ENV:-}"

  if [[ -n "$session" ]] && command -v tmux >/dev/null 2>&1 && tmux has-session -t "=$session" 2>/dev/null; then
    local existing_dir
    existing_dir="$(tmux show-environment -t "=$session" REPO_DIR 2>/dev/null | sed 's/^REPO_DIR=//' || true)"
    if [[ -n "$repo_dir" && "$existing_dir" == "$repo_dir" ]]; then
      # Teardown active stage agents with quit reason before killing the session
      if [[ -n "${STATE_FILE:-}" && -f "${STATE_FILE:-}" ]]; then
        wavemill_teardown_active_stages_for_quit "$STATE_FILE"
      fi
      term_kill_session "$session" || cleanup_status="partial"
    fi
  fi

  if [[ -n "$launch_plan_file" && -f "$launch_plan_file" && -n "${STATE_FILE:-}" && -f "${STATE_FILE:-}" ]]; then
    # Through state_mutate (lock + write guard), never a private jq > mv.
    state_mutate "$STATE_FILE" '
        ($plan[0].tasks // [] | map(.issue)) as $issues
        | .tasks = ((.tasks // {}) | with_entries(select((.key as $k | $issues | index($k)) | not)))
      ' --slurpfile plan "$launch_plan_file" 2>/dev/null || cleanup_status="partial"
  fi

  if [[ -n "$launch_plan_file" && -f "$launch_plan_file" ]]; then
    while IFS= read -r path; do
      [[ -n "$path" ]] || continue
      case "$path" in
        /tmp/"$session"-*)
          rm -f "$path" 2>/dev/null || cleanup_status="partial"
          ;;
      esac
    done < <(jq -r '.tasks[]? | .taskPacketFile, .taskPacketDetailsFile, .issueJsonFile, .routeFile, .taskScorerResultFile | select(type == "string" and length > 0)' "$launch_plan_file" 2>/dev/null || true)
  fi

  local path
  for path in "$launch_plan_file" "$status_log_file" "$launched_issues_file" "$monitor_script" "$monitor_env"; do
    [[ -n "$path" ]] || continue
    case "$path" in
      /tmp/"$session"-*|/tmp/"$session".*)
        rm -f "$path" 2>/dev/null || cleanup_status="partial"
        ;;
    esac
  done

  if declare -F startup_log >/dev/null 2>&1; then
    startup_log "Cleanup after failed startup: $cleanup_status"
  elif declare -F log_warn >/dev/null 2>&1; then
    log_warn "Cleanup after failed startup: $cleanup_status"
  fi

  printf '%s\n' "$cleanup_status"
}

wavemill_warn() {
  local message="$*"
  if declare -F log_warn >/dev/null 2>&1; then
    log_warn "$message"
  else
    printf 'WARN: %s\n' "$message" >&2
  fi
}

wavemill_git_remote_timeout_seconds() {
  local raw="${WAVEMILL_GIT_REMOTE_TIMEOUT_SECONDS:-}"

  if [[ -z "$raw" ]]; then
    printf '%s\n' "$WAVEMILL_GIT_REMOTE_TIMEOUT_DEFAULT"
    return 0
  fi

  if [[ "$raw" =~ ^[0-9]+$ ]] \
    && (( raw >= WAVEMILL_GIT_REMOTE_TIMEOUT_MIN )) \
    && (( raw <= WAVEMILL_GIT_REMOTE_TIMEOUT_MAX )); then
    printf '%s\n' "$raw"
    return 0
  fi

  if [[ "${__WAVEMILL_GIT_REMOTE_TIMEOUT_INVALID_WARNED:-false}" != "true" ]]; then
    wavemill_warn "Invalid WAVEMILL_GIT_REMOTE_TIMEOUT_SECONDS=$raw; using default ${WAVEMILL_GIT_REMOTE_TIMEOUT_DEFAULT}s"
    __WAVEMILL_GIT_REMOTE_TIMEOUT_INVALID_WARNED="true"
  fi

  printf '%s\n' "$WAVEMILL_GIT_REMOTE_TIMEOUT_DEFAULT"
}

_wavemill_kill_process_tree() {
  local pid="${1:-}"
  [[ "$pid" =~ ^[0-9]+$ ]] || return 0

  if command -v pgrep >/dev/null 2>&1; then
    local child_pid
    while IFS= read -r child_pid; do
      [[ "$child_pid" =~ ^[0-9]+$ ]] || continue
      _wavemill_kill_process_tree "$child_pid"
    done < <(pgrep -P "$pid" 2>/dev/null || true)
  fi

  kill -TERM "$pid" 2>/dev/null || true
  sleep 1
  kill -KILL "$pid" 2>/dev/null || true
}

wavemill_collect_descendant_pids() {
  local root_pid="${1:-}" pid children child
  [[ "$root_pid" =~ ^[0-9]+$ ]] || return 0
  command -v pgrep >/dev/null 2>&1 || return 1

  local -a queue=("$root_pid")
  local idx=0
  while (( idx < ${#queue[@]} )); do
    pid="${queue[idx]}"
    idx=$((idx + 1))
    children="$(pgrep -P "$pid" 2>/dev/null || true)"
    while IFS= read -r child; do
      [[ "$child" =~ ^[0-9]+$ ]] || continue
      printf '%s\n' "$child"
      queue+=("$child")
    done <<< "$children"
  done
}

wavemill_process_command_line() {
  local pid="${1:-}" command_line=""
  [[ "$pid" =~ ^[0-9]+$ ]] || return 1
  kill -0 "$pid" 2>/dev/null || return 1

  command_line="$(ps -p "$pid" -o command= 2>/dev/null || ps -o command= -p "$pid" 2>/dev/null || true)"
  command_line="$(printf '%s' "$command_line" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//')"
  [[ -n "$command_line" ]] || return 1
  printf '%s\n' "$command_line"
}

# HOK-2579: a safe-to-display process identity for blocked-completion
# liveness diagnostics. Never returns raw argv — Codex Computer Use
# descendants can carry a serialized coding prompt in their command line,
# and that text must never reach logs, hooks, or attention state.
#
# Prefers `ps -o comm=` (the executable only, no arguments), basename'd.
# Falls back to the first whitespace-separated token of the caller-supplied
# command_line (also basename'd), then to a bare "pid N". The result is
# always piped through sanitize_blocked_completion_text so a hostile
# executable name cannot smuggle newlines or control characters through
# either path.
mill_blocking_process_identity() {
  local pid="${1:-}" command_line="${2:-}" comm="" identity=""

  if [[ "$pid" =~ ^[0-9]+$ ]] && command -v ps >/dev/null 2>&1; then
    comm="$(ps -p "$pid" -o comm= 2>/dev/null || true)"
    comm="$(printf '%s' "$comm" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//')"
  fi

  if [[ -n "$comm" ]]; then
    identity="$(basename "$comm" 2>/dev/null || true)"
  elif [[ -n "$command_line" ]]; then
    identity="$(basename "${command_line%% *}" 2>/dev/null || true)"
  fi

  if [[ -n "$identity" ]]; then
    identity="$identity (pid ${pid:-unknown})"
  else
    identity="pid ${pid:-unknown}"
  fi

  sanitize_blocked_completion_text "$identity"
}

_with_timeout() {
  local secs="${1:-}"

  [[ "$secs" =~ ^[0-9]+([.][0-9]+)?$ ]] || return 1
  shift || return 1
  (( $# > 0 )) || return 1

  # HOK-3190: GNU timeout fork+execs its argument, so it cannot invoke a
  # bash function (`timeout: failed to run command '<fn>': No such file or
  # directory`). When the first positional is a shell function (e.g.
  # `wavemill_run_tool`), skip the external timeout commands and fall
  # through to the manual watchdog, which uses bash job control and can
  # call functions. External commands keep the fast exec path.
  if ! declare -F "$1" >/dev/null 2>&1; then
    if command -v timeout >/dev/null 2>&1; then
      timeout "$secs" "$@"
      return $?
    fi
    if command -v gtimeout >/dev/null 2>&1; then
      gtimeout "$secs" "$@"
      return $?
    fi
  fi

  local marker_dir timeout_marker cmd_pid watchdog_pid rc=0
  marker_dir="${TMPDIR:-/tmp}"
  timeout_marker="$(mktemp "${marker_dir%/}/wavemill-timeout.XXXXXX")" || return 1
  rm -f "$timeout_marker"

  "$@" &
  cmd_pid=$!

  (
    sleep "$secs" || exit 0
    : > "$timeout_marker"
    _wavemill_kill_process_tree "$cmd_pid"
  ) >/dev/null 2>&1 &
  watchdog_pid=$!

  wait "$cmd_pid" 2>/dev/null || rc=$?

  if command -v pkill >/dev/null 2>&1; then
    pkill -P "$watchdog_pid" 2>/dev/null || true
  fi
  kill "$watchdog_pid" 2>/dev/null || true
  wait "$watchdog_pid" 2>/dev/null || true

  if [[ -f "$timeout_marker" ]]; then
    rc=124
  fi
  rm -f "$timeout_marker"

  return "$rc"
}

wavemill_git_remote_with_timeout() {
  local timeout_seconds="${1:-}"
  shift || true

  [[ "$timeout_seconds" =~ ^[0-9]+$ ]] || return 1
  (( $# > 0 )) || return 1

  if command -v timeout >/dev/null 2>&1; then
    timeout "$timeout_seconds" git "$@"
    return $?
  fi
  if command -v gtimeout >/dev/null 2>&1; then
    gtimeout "$timeout_seconds" git "$@"
    return $?
  fi

  local marker_dir timeout_marker cmd_pid watchdog_pid rc=0
  local process_group_pid=""
  marker_dir="${TMPDIR:-/tmp}"
  timeout_marker="$(mktemp "${marker_dir%/}/wavemill-git-timeout.XXXXXX")" || return 1
  rm -f "$timeout_marker"

  if command -v setsid >/dev/null 2>&1; then
    setsid git "$@" &
    cmd_pid=$!
    process_group_pid="$cmd_pid"
  else
    git "$@" &
    cmd_pid=$!
  fi

  (
    sleep "$timeout_seconds"
    : > "$timeout_marker"
    if [[ -n "$process_group_pid" ]]; then
      kill -TERM -- "-$process_group_pid" 2>/dev/null || true
      sleep 1
      kill -KILL -- "-$process_group_pid" 2>/dev/null || true
    else
      _wavemill_kill_process_tree "$cmd_pid"
    fi
  ) >/dev/null 2>&1 &
  watchdog_pid=$!

  wait "$cmd_pid" 2>/dev/null || rc=$?
  kill "$watchdog_pid" 2>/dev/null || true

  if [[ -f "$timeout_marker" ]]; then
    rc=124
  fi
  rm -f "$timeout_marker"

  return "$rc"
}

# Backwards-compatible wrapper for callers that haven't migrated to load_config()
detect_project_name() {
  local repo_dir="${1:-$PWD}"

  # If load_config() already ran, PROJECT_NAME is set
  if [[ -n "${PROJECT_NAME:-}" ]]; then
    echo "$PROJECT_NAME"
    return
  fi

  # Legacy fallback
  local project_name=""
  project_name=$(wavemill_load_config "$repo_dir" | jq -r '.linear.project // empty' 2>/dev/null)
  if [[ -z "$project_name" ]]; then
    project_name="${PROJECT_NAME:-}"
  fi
  echo "$project_name"
}

# Returns the operating mode for a specific model: normal|constrained|survival
get_model_operating_mode() {
  local model_id="$1"
  local repo_dir="${2:-${REPO_DIR:-$PWD}}"
  local tools_dir="${TOOLS_DIR:-${repo_dir%/}/tools}"

  wavemill_run_tool "get-operating-mode.ts" model "$model_id" --repo-dir "$repo_dir" 2>/dev/null || echo "normal"
}

# Returns exit code 0 if any model is healthy, 1 if all are degraded/exhausted.
# On unexpected errors (exit code > 1, e.g. npx not found), returns 0 to safely assume models are healthy.
has_any_healthy_model() {
  local repo_dir="${1:-${REPO_DIR:-$PWD}}"
  local tools_dir="${TOOLS_DIR:-${repo_dir%/}/tools}"

  wavemill_run_tool "get-operating-mode.ts" any-healthy --repo-dir "$repo_dir" 2>/dev/null
  local exit_code=$?
  if [[ $exit_code -gt 1 ]]; then
    return 0  # Unexpected error, assume models are healthy
  fi
  return $exit_code  # Pass through 0 or 1
}

# ============================================================================
# EFFECTIVE MAX PARALLEL (HOK-3405)
# ============================================================================

# Returns the number of CPU cores; empty string on failure.
_host_cores() {
  if [[ -n "${WAVEMILL_HOST_CORES_OVERRIDE:-}" ]]; then
    printf '%s' "$WAVEMILL_HOST_CORES_OVERRIDE"
    return 0
  fi
  local n
  if n="$(getconf _NPROCESSORS_ONLN 2>/dev/null)" && [[ -n "$n" ]]; then
    printf '%s' "$n"; return 0
  fi
  if n="$(sysctl -n hw.ncpu 2>/dev/null)" && [[ -n "$n" ]]; then
    printf '%s' "$n"; return 0
  fi
  if n="$(nproc 2>/dev/null)" && [[ -n "$n" ]]; then
    printf '%s' "$n"; return 0
  fi
  return 0
}

# Returns the 5-minute load average; empty string on failure.
_host_load_5m() {
  if [[ -n "${WAVEMILL_HOST_LOAD_5M_FILE:-}" ]]; then
    if [[ -r "$WAVEMILL_HOST_LOAD_5M_FILE" ]]; then
      local _load_token
      read -r _load_token _ < "$WAVEMILL_HOST_LOAD_5M_FILE" 2>/dev/null || true
      printf '%s' "$_load_token"
    fi
    return 0
  fi
  if [[ -r /proc/loadavg ]]; then
    local _load_5m
    read -r _ _load_5m _ < /proc/loadavg 2>/dev/null || true
    printf '%s' "$_load_5m"
    return 0
  fi
  local sysctl_out
  sysctl_out="$(sysctl -n vm.loadavg 2>/dev/null)" || true
  if [[ -n "$sysctl_out" ]]; then
    # Format: { 1m 5m 15m } — field 1 is '{', field 3 is the 5m value
    printf '%s' "$sysctl_out" | awk '{print $3}'
    return 0
  fi
  uptime 2>/dev/null | awk -F'load average[s]?:' '{print $2}' | awk -F'[, ]+' '{print $3}' || true
  return 0
}

_global_operating_mode() {
  wavemill_run_tool "get-operating-mode.ts" global --repo-dir "$REPO_DIR" 2>/dev/null || echo "normal"
}

# Sets EFFECTIVE_MAX_PARALLEL and EFFECTIVE_MAX_PARALLEL_CAUSE.
# EFFECTIVE_MAX_PARALLEL_CAUSE is empty when limit equals MAX_PARALLEL,
# "host-load" when host load drove a reduction, "models-degraded" when model
# health did. When both trigger and produce equal limits, "host-load" wins.
_update_effective_max_parallel() {
  EFFECTIVE_MAX_PARALLEL="$MAX_PARALLEL"
  EFFECTIVE_MAX_PARALLEL_CAUSE=""

  # --- load limit ---
  local load_limit="$MAX_PARALLEL"
  local cores load threshold
  cores="$(_host_cores)"
  load="$(_host_load_5m)"
  if [[ -n "$cores" && -n "$load" ]]; then
    threshold=$(( cores * 2 ))
    # Use awk for floating-point comparison (load may be a decimal)
    if awk -v l="$load" -v t="$threshold" 'BEGIN { exit (l > t) ? 0 : 1 }'; then
      load_limit=1
    fi
  fi

  # --- model limit ---
  local model_limit="$MAX_PARALLEL"
  if ! has_any_healthy_model "$REPO_DIR"; then
    local global_mode
    global_mode="$(_global_operating_mode)"
    case "$global_mode" in
      survival)
        if (( MAX_PARALLEL > 1 )); then
          model_limit=1
        fi
        ;;
      constrained)
        if (( MAX_PARALLEL > 3 )); then
          model_limit=3
        fi
        ;;
    esac
  fi

  # Stricter of the two; prefer host-load when both yield the same reduction
  if (( load_limit <= model_limit )); then
    EFFECTIVE_MAX_PARALLEL="$load_limit"
    if (( load_limit < MAX_PARALLEL )); then
      EFFECTIVE_MAX_PARALLEL_CAUSE="host-load"
    fi
  else
    EFFECTIVE_MAX_PARALLEL="$model_limit"
    if (( model_limit < MAX_PARALLEL )); then
      EFFECTIVE_MAX_PARALLEL_CAUSE="models-degraded"
    fi
  fi
}

# Returns the single status-line string for the max-parallel setting.
# Args: effective max_parallel cause annotation
_format_max_parallel_status_line() {
  local effective="$1" max_parallel="$2" cause="$3" annotation="$4"
  case "$cause" in
    host-load)
      printf 'Max parallel: %s (reduced from %s - host load high)%s' \
        "$effective" "$max_parallel" "$annotation"
      ;;
    models-degraded)
      printf 'Max parallel: %s (reduced from %s - all models degraded)%s' \
        "$effective" "$max_parallel" "$annotation"
      ;;
    *)
      printf 'Max parallel: %s%s' "$max_parallel" "$annotation"
      ;;
  esac
}

# ============================================================================
# PR CACHE HELPERS
# ============================================================================

# HOK-3206: one batched PR query per monitor pass feeds every per-task PR
# reader. The cache file stays the raw `gh pr list --json` array (readers such
# as the condition reconciler and the dashboard parse it directly); a sidecar
# `<cache>.meta.json` records which head branches the query covered and when,
# so a reader can tell "no PR for this branch" apart from "branch not queried".
#
# Keep the field list in sync with PR_CACHE_FIELDS in session-gh-cache.ts.
WAVEMILL_PR_CACHE_FIELDS="number,headRefName,headRefOid,baseRefName,state,mergedAt,mergeable,mergeStateStatus,statusCheckRollup,labels,url,title,body,createdAt,updatedAt"
WAVEMILL_PR_CACHE_BATCH_LIMIT=100

wavemill_pr_cache_file() {
  printf '%s\n' "${MONITOR_PR_CACHE:-/tmp/${SESSION:-wavemill}-pr-cache.json}"
}

# HOK-3235: internal, caller-scoped PR cache bypass. Only `wavemill_pr_live_read`
# below (and tests that pin that contract) set it; it is NOT a user-facing env
# var and must never appear outside this file's cache readers.
# allow-feature-flag: internal variable, not operator-facing
_PR_CACHE_BYPASS="${_PR_CACHE_BYPASS:-0}"

_wavemill_pr_cache_bypass_active() {
  [[ "${_PR_CACHE_BYPASS:-0}" == "1" ]]
}

# wavemill_pr_live_read <cmd> [args...]
# Run a cached PR/repo reader in a subshell that bypasses the batched cache,
# so a terminal "no PR" verdict is confirmed against live `gh`. Replaces the
# retired batched-cache kill-switch prefix used at the monitor's NoPR sites
# (HOK-3227).
wavemill_pr_live_read() {
  local _PR_CACHE_BYPASS=1
  "$@"
}

# Append one marker byte to a per-cache counter file. Lookups usually run in
# `$(...)` subshells, so in-process counters would be lost; the monitor reads
# and truncates these files once per pass for monitor-timing.json.
_wavemill_pr_cache_count() {
  local kind="$1"
  printf '.' >> "$(wavemill_pr_cache_file).${kind}" 2>/dev/null || true
}

# wavemill_pr_cache_refresh [branch...]
# With branches: one `gh pr list --state all --search 'head:<b1> head:<b2> …'`
# (GitHub search ORs repeated head: qualifiers). Without branches, or when the
# search fails: the unfiltered open-PR dump. Writes cache + meta atomically.
wavemill_pr_cache_refresh() {
  local cache_file meta_file tmp_file search="" branch meta_json
  local -a branches=()
  cache_file="$(wavemill_pr_cache_file)"
  meta_file="${cache_file}.meta.json"
  for branch in "$@"; do
    [[ -n "$branch" ]] && branches+=("$branch")
  done
  # Per-writer tmp file: monitor and dashboard both refresh this cache, and a
  # shared "${cache_file}.tmp" leads to a race where one writer's mv consumes
  # the file before the other's mv runs.
  tmp_file="$(mktemp "${cache_file}.tmp.XXXXXX" 2>/dev/null)" || return 0

  if (( ${#branches[@]} > 0 )) && ! _wavemill_pr_cache_bypass_active; then
    search="$(printf 'head:%s\n' "${branches[@]}" | sort -u | tr '\n' ' ')"
    if ! _with_timeout "${API_TIMEOUT:-30}" gh pr list --state all --limit "$WAVEMILL_PR_CACHE_BATCH_LIMIT" \
         --search "${search% }" --json "$WAVEMILL_PR_CACHE_FIELDS" \
         < /dev/null 2>/dev/null > "$tmp_file" \
       || ! meta_json="$(jq -ce --arg branchList "$(printf '%s\n' "${branches[@]}")" \
         --argjson limit "$WAVEMILL_PR_CACHE_BATCH_LIMIT" '
         select(type == "array")
         | {
             schemaVersion: 1,
             branches: ($branchList | split("\n") | map(select(length > 0)) | unique),
             complete: (length < $limit),
             writtenAt: (now | floor)
           } # A full page may have truncated branches.
         ' "$tmp_file" 2>/dev/null)"; then
      search=""
    fi
  fi

  if [[ -z "$search" ]]; then
    if ! gh pr list --json "$WAVEMILL_PR_CACHE_FIELDS" --limit 50 \
         < /dev/null 2>/dev/null > "$tmp_file"; then
      rm -f "$tmp_file"
      return 0
    fi
    meta_json="$(jq -cn '{schemaVersion: 1, branches: [], complete: true, writtenAt: (now | floor)}')" || meta_json=""
  fi

  if [[ -s "$tmp_file" ]] && mv "$tmp_file" "$cache_file" 2>/dev/null; then
    # Per-writer meta tmp too: concurrent refreshes in subshells share $$.
    local meta_tmp
    if meta_tmp="$(mktemp "${meta_file}.tmp.XXXXXX" 2>/dev/null)"; then
      if [[ -n "$meta_json" ]] && printf '%s\n' "$meta_json" > "$meta_tmp" 2>/dev/null; then
        mv "$meta_tmp" "$meta_file" 2>/dev/null || true
      fi
      rm -f "$meta_tmp" 2>/dev/null || true
    fi
  else
    rm -f "$tmp_file"
  fi
  return 0
}

# Exit 0 when the batched cache was written by a covered refresh no older than
# WAVEMILL_PR_CACHE_MAX_AGE_SECONDS (default 180). Readers then trust it.
wavemill_pr_cache_usable() {
  local cache_file meta_file written_at now
  _wavemill_pr_cache_bypass_active && return 1
  cache_file="$(wavemill_pr_cache_file)"
  meta_file="${cache_file}.meta.json"
  [[ -f "$cache_file" && -f "$meta_file" ]] || return 1
  written_at="$(jq -r '.writtenAt // 0' "$meta_file" 2>/dev/null || echo 0)"
  [[ "$written_at" =~ ^[0-9]+$ ]] || return 1
  now="$(date +%s)"
  (( now - written_at <= ${WAVEMILL_PR_CACHE_MAX_AGE_SECONDS:-180} ))
}

# wavemill_pr_cache_covers_branch <branch>
# Exit 0 when the last batched query searched <branch> and was not truncated,
# so an absent row means "no PR for this branch".
wavemill_pr_cache_covers_branch() {
  local branch="${1:-}"
  [[ -n "$branch" ]] || return 1
  wavemill_pr_cache_usable || return 1
  jq -e --arg b "$branch" '.complete == true and ((.branches // []) | index($b) != null)' \
    "$(wavemill_pr_cache_file).meta.json" >/dev/null 2>&1
}

# wavemill_pr_cache_row_by_pr <pr>
# Prints the compact cached row for PR <pr>; exit 1 on miss (caller asks gh).
wavemill_pr_cache_row_by_pr() {
  local pr="${1:-}" row
  [[ "$pr" =~ ^[0-9]+$ ]] || return 1
  if ! wavemill_pr_cache_usable; then
    _wavemill_pr_cache_bypass_active || _wavemill_pr_cache_count misses
    return 1
  fi
  row="$(jq -c --argjson pr "$pr" '(if type == "array" then . else [] end) | map(select(.number == $pr)) | .[0] // empty' \
    "$(wavemill_pr_cache_file)" 2>/dev/null || true)"
  if [[ -z "$row" ]]; then
    _wavemill_pr_cache_count misses
    return 1
  fi
  _wavemill_pr_cache_count hits
  printf '%s\n' "$row"
}

# wavemill_pr_cache_rows_for_branch <branch>
# Prints a JSON array of cached rows for <branch> (newest first, possibly
# empty); exit 1 when the branch was not covered by the last batched query.
wavemill_pr_cache_rows_for_branch() {
  local branch="${1:-}"
  if ! wavemill_pr_cache_covers_branch "$branch"; then
    _wavemill_pr_cache_bypass_active || _wavemill_pr_cache_count misses
    return 1
  fi
  _wavemill_pr_cache_count hits
  jq -c --arg b "$branch" '(if type == "array" then . else [] end) | map(select(.headRefName == $b)) | sort_by(-.number)' \
    "$(wavemill_pr_cache_file)" 2>/dev/null || return 1
}

# wavemill_pr_cache_lookup_pr <pr> <field>   — one field of a cached PR row.
wavemill_pr_cache_lookup_pr() {
  local pr="${1:-}" field="${2:-}" row
  [[ -n "$field" ]] || return 1
  row="$(wavemill_pr_cache_row_by_pr "$pr")" || return 1
  jq -r --arg f "$field" '.[$f] // empty | if type == "string" then . else tojson end' <<<"$row" 2>/dev/null
}

# wavemill_pr_cache_lookup <branch> <field>  — field of the newest PR for a branch.
wavemill_pr_cache_lookup() {
  local branch="${1:-}" field="${2:-}" rows
  [[ -n "$field" ]] || return 1
  rows="$(wavemill_pr_cache_rows_for_branch "$branch")" || return 1
  jq -r --arg f "$field" '.[0][$f] // empty | if type == "string" then . else tojson end' <<<"$rows" 2>/dev/null
}

wavemill_pr_lookup_by_branch() {
  local branch="${1:-}"
  local cache_file
  cache_file="$(wavemill_pr_cache_file)"
  [[ -n "$branch" && -f "$cache_file" ]] || return 0
  jq -r --arg b "$branch" \
    '.[] | select(.headRefName == $b) | .number' \
    "${cache_file}" 2>/dev/null | head -1
}

# ── Session repo cache (HOK-3206) ────────────────────────────────────────────
# `gh repo view` and branch-protection required checks are session constants.
# /tmp/${SESSION}-repo.json = {nameWithOwner, defaultBranch,
# requiredChecks: {<base>: [names]}}; written once per base branch per
# session and read by both the shell and TS (WAVEMILL_SESSION_REPO_CACHE).

wavemill_session_repo_cache_file() {
  printf '%s\n' "${WAVEMILL_SESSION_REPO_CACHE:-/tmp/${SESSION:-wavemill}-repo.json}"
}

# Canonical path of the repo the session cache belongs to. The cache file is
# named by tmux session, which is reused across repos, so every writer stamps
# `.repoDir` and every reader ignores a cache stamped for another repo (or not
# stamped at all) instead of serving another repo's name and protection.
wavemill_session_repo_cache_repo_dir() {
  local dir="${1:-${WAVEMILL_SESSION_REPO_DIR:-${REPO_DIR:-}}}"
  [[ -n "$dir" ]] || return 0
  (cd "$dir" 2>/dev/null && pwd -P) || true
}

# Print the session repo cache only when it belongs to this session's repo.
wavemill_session_repo_cache_read() {
  local cache_file expected
  _wavemill_pr_cache_bypass_active && return 0
  cache_file="$(wavemill_session_repo_cache_file)"
  [[ -f "$cache_file" ]] || return 0
  expected="$(wavemill_session_repo_cache_repo_dir)"
  [[ -n "$expected" ]] || return 0
  jq -c --arg dir "$expected" 'select(type == "object" and .repoDir == $dir)' "$cache_file" 2>/dev/null || true
}

# wavemill_session_repo_cache_refresh [repo_dir] [base_branch...] [--force]
# Fills missing entries only (one `gh repo view` per session, one protection
# read per base branch). --force refetches everything.
wavemill_session_repo_cache_refresh() {
  local repo_dir="${REPO_DIR:-$PWD}" force="false" cache_file current nwo default_branch base contexts repo_id
  local -a bases=()
  local arg first=1
  for arg in "$@"; do
    if [[ "$arg" == "--force" ]]; then
      force="true"
    elif (( first )); then
      [[ -n "$arg" ]] && repo_dir="$arg"
      first=0
    else
      [[ -n "$arg" ]] && bases+=("$arg")
    fi
  done
  _wavemill_pr_cache_bypass_active && return 0
  cache_file="$(wavemill_session_repo_cache_file)"
  repo_id="$(wavemill_session_repo_cache_repo_dir "$repo_dir")"
  [[ -n "$repo_id" ]] || return 0
  current='{}'
  # A cache left by another repo's mill under the same session name (or an
  # unstamped legacy one) is discarded, never extended.
  if [[ "$force" != "true" && -f "$cache_file" ]] \
    && jq -e --arg dir "$repo_id" 'type == "object" and .repoDir == $dir' "$cache_file" >/dev/null 2>&1; then
    current="$(cat "$cache_file")"
  fi
  current="$(jq -c --arg dir "$repo_id" '.repoDir = $dir' <<<"$current")"

  nwo="$(jq -r '.nameWithOwner // empty' <<<"$current")"
  if [[ -z "$nwo" ]]; then
    local repo_json
    repo_json="$(cd "$repo_dir" 2>/dev/null && _with_timeout "${API_TIMEOUT:-30}" gh repo view --json nameWithOwner,defaultBranchRef 2>/dev/null || true)"
    [[ -n "$repo_json" ]] || repo_json='{}'
    nwo="$(jq -r '.nameWithOwner // empty' <<<"$repo_json" 2>/dev/null || true)"
    default_branch="$(jq -r '.defaultBranchRef.name // empty' <<<"$repo_json" 2>/dev/null || true)"
    [[ -n "$nwo" ]] || return 0
    current="$(jq -c --arg nwo "$nwo" --arg db "$default_branch" \
      '.nameWithOwner = $nwo | (if $db != "" then .defaultBranch = $db else . end)' <<<"$current")"
  fi

  for base in "${bases[@]}"; do
    jq -e --arg b "$base" '(.requiredChecks // {}) | has($b)' <<<"$current" >/dev/null 2>&1 && continue
    # A 404 (no protection) is a real, cacheable answer: record []. Any
    # other failure leaves the base unrecorded so readers ask GitHub.
    local protection_err
    protection_err="$(mktemp 2>/dev/null)" || continue
    if contexts="$(_with_timeout "${API_TIMEOUT:-30}" gh api "repos/${nwo}/branches/${base}/protection/required_status_checks" \
         --jq '.contexts // []' 2>"$protection_err")" && jq -e 'type == "array"' <<<"$contexts" >/dev/null 2>&1; then
      :
    elif grep -qiE 'not found|404|not protected' "$protection_err" 2>/dev/null; then
      contexts='[]'
    else
      rm -f "$protection_err"
      continue
    fi
    rm -f "$protection_err"
    current="$(jq -c --arg b "$base" --argjson c "$contexts" '.requiredChecks[$b] = $c' <<<"$current")"
  done

  current="$(jq -c --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" '.updatedAt = $at' <<<"$current")"
  local cache_tmp
  cache_tmp="$(mktemp "${cache_file}.tmp.XXXXXX" 2>/dev/null)" || return 0
  if printf '%s\n' "$current" > "$cache_tmp"; then
    mv "$cache_tmp" "$cache_file" 2>/dev/null || true
  fi
  rm -f "$cache_tmp" 2>/dev/null || true
  return 0
}

# Cached nameWithOwner, or a live `gh repo view` when the cache misses.
wavemill_repo_name_with_owner() {
  local repo_dir="${1:-${REPO_DIR:-$PWD}}" nwo=""
  nwo="$(wavemill_session_repo_cache_read | jq -r '.nameWithOwner // empty' 2>/dev/null || true)"
  if [[ -z "$nwo" ]]; then
    nwo="$(cd "$repo_dir" 2>/dev/null && gh repo view --json nameWithOwner --jq .nameWithOwner 2>/dev/null || true)"
  fi
  printf '%s\n' "$nwo"
}

wavemill_default_attempt_id() {
  local issue="${1:-}" branch="${2:-}"
  if [[ -n "$issue" ]]; then
    printf '%s-a1\n' "$issue"
  else
    printf 'attempt-%s\n' "$(printf '%s' "$branch" | tr '/[:space:]' '--' | tr -cd '[:alnum:]._-' | sed 's/--*/-/g')"
  fi
}

wavemill_attempt_context_json() {
  local issue="${1:-}" attempt_id="${2:-}" original_branch="${3:-}" effective_branch="${4:-}" base_branch="${5:-}" source="${6:-fresh-launch}"
  [[ -n "$attempt_id" ]] || attempt_id="$(wavemill_default_attempt_id "$issue" "$effective_branch")"
  jq -cn \
    --arg issue "$issue" \
    --arg attemptId "$attempt_id" \
    --arg originalBranch "$original_branch" \
    --arg effectiveBranch "$effective_branch" \
    --arg baseBranch "$base_branch" \
    --arg source "$source" \
    --arg runEpoch "${WAVEMILL_RUN_EPOCH:-${RUN_EPOCH:-}}" \
    '{
      schemaVersion: 1,
      issue: $issue,
      attemptId: $attemptId,
      originalBranch: $originalBranch,
      effectiveBranch: $effectiveBranch,
      baseBranch: $baseBranch,
      source: $source,
      runEpoch: (if $runEpoch == "" then null else $runEpoch end)
    }'
}

wavemill_branch_ref_exists() {
  local branch="${1:-}"
  [[ -n "$branch" && -n "${REPO_DIR:-}" ]] || return 1
  git -C "$REPO_DIR" show-ref --verify --quiet "refs/heads/$branch" 2>/dev/null && return 0
  git -C "$REPO_DIR" show-ref --verify --quiet "refs/remotes/origin/$branch" 2>/dev/null && return 0
  return 1
}

wavemill_allocate_retry_attempt_identity() {
  local issue="${1:-}" slug="${2:-}" branch="${3:-}" worktree_root="${4:-${WORKTREE_ROOT:-}}" base_branch="${5:-${BASE_BRANCH:-}}"
  local n candidate_branch candidate_slug candidate_worktree
  [[ -n "$slug" && -n "$branch" ]] || return 1

  n=2
  while :; do
    candidate_branch="${branch}-r${n}"
    candidate_slug="${slug}-r${n}"
    candidate_worktree="${worktree_root%/}/${candidate_slug}"
    if ! wavemill_branch_ref_exists "$candidate_branch" && [[ ! -e "$candidate_worktree" ]]; then
      WAVEMILL_ATTEMPT_ID="${issue}-r${n}"
      WAVEMILL_ATTEMPT_BRANCH="$candidate_branch"
      WAVEMILL_ATTEMPT_SLUG="$candidate_slug"
      WAVEMILL_ATTEMPT_WORKTREE="$candidate_worktree"
      wavemill_attempt_context_json "$issue" "$WAVEMILL_ATTEMPT_ID" "$branch" "$candidate_branch" "$base_branch" "fresh-launch-retry"
      return 0
    fi
    n=$((n + 1))
  done
}

wavemill_pr_candidates_for_branch() {
  local branch="${1:-}"
  [[ -n "$branch" ]] || { printf '[]\n'; return 0; }
  local cached_rows
  # HOK-3206: the per-pass batched query covers every task branch.
  if cached_rows="$(wavemill_pr_cache_rows_for_branch "$branch")"; then
    jq -c --argjson limit "${WAVEMILL_PR_ATTEMPT_LIMIT:-20}" \
      '.[0:$limit] | map({number, state, mergedAt, headRefName, headRefOid, baseRefName, title, body, createdAt, updatedAt, url})' \
      <<<"$cached_rows"
    return 0
  fi
  _with_timeout "${API_TIMEOUT:-30}" gh pr list --head "$branch" --state all --limit "${WAVEMILL_PR_ATTEMPT_LIMIT:-20}" \
    --json number,state,mergedAt,headRefName,headRefOid,baseRefName,title,body,createdAt,updatedAt,url 2>/dev/null
}

wavemill_resolve_pr_attempt() {
  local issue="${1:-}" branch="${2:-}" base_branch="${3:-}" head_sha="${4:-}" attempt_id="${5:-}" linear_state="${6:-}" challenge_pair="${7:-}" challenge_role="${8:-}"
  local candidates rc=0 root_issue
  # A challenger task ID (<ID>_c) also matches PRs that name its base issue.
  root_issue="$(task_identity_parse "$issue" | cut -f2 || true)"
  [[ -n "$root_issue" ]] || root_issue="$issue"
  candidates="$(wavemill_pr_candidates_for_branch "$branch")" || rc=$?
  if [[ "$rc" -ne 0 || -z "$candidates" ]] || ! jq -e 'type == "array"' >/dev/null 2>&1 <<<"$candidates"; then
    jq -cn \
      --arg issue "$issue" \
      --arg branch "$branch" \
      --arg baseBranch "$base_branch" \
      --arg reason "github_unverifiable" \
      '{
        schemaVersion: 1,
        classification: "unverifiable",
        issue: $issue,
        branch: $branch,
        baseBranch: $baseBranch,
        reason: $reason,
        checkedAt: (now | todateiso8601),
        candidates: []
      }'
    return 0
  fi

  jq -cn \
    --argjson candidates "$candidates" \
    --arg issue "$issue" \
    --arg branch "$branch" \
    --arg baseBranch "$base_branch" \
    --arg headSha "$head_sha" \
    --arg attemptId "$attempt_id" \
    --arg linearState "$linear_state" \
    --arg challengePair "$challenge_pair" \
    --arg challengeRole "$challenge_role" \
    --arg rootIssue "$root_issue" \
    '
    def down: ascii_downcase;
    def contains_ci($needle):
      (($needle // "") != "") and ((. // "" | down) | contains($needle | down));
    def normalized_state:
      if (.mergedAt // null) != null then "MERGED" else (.state // "") end;
    ($linearState | down) as $linearStateNorm
    | ($candidates
      | map(. + {
          normalizedState: normalized_state,
          branchMatches: ((.headRefName // "") == $branch),
          baseMatches: (($baseBranch == "") or ((.baseRefName // "") == $baseBranch)),
          headMatches: (($headSha != "") and ((.headRefOid // "") == $headSha)),
          issueMatches: (((.title // "") | contains_ci($issue)) or ((.body // "") | contains_ci($issue)) or (($rootIssue != $issue) and (((.title // "") | contains_ci($rootIssue)) or ((.body // "") | contains_ci($rootIssue))))),
          attemptMatches: (($attemptId != "") and (((.title // "") | contains_ci($attemptId)) or ((.body // "") | contains_ci($attemptId)))),
          challengeMatches: (($challengePair != "") and (((.title // "") | contains_ci($challengePair)) or ((.body // "") | contains_ci($challengePair))))
        })
      | map(. + {
          currentEvidence: (.headMatches or .issueMatches or .attemptMatches or .challengeMatches),
          mismatchReason:
            (if (.branchMatches | not) then "head_branch_mismatch"
             elif (.baseMatches | not) then "base_mismatch"
             elif ((.headMatches or .issueMatches or .attemptMatches or .challengeMatches) | not) then "branch_only_match"
             else "" end)
        })) as $scored
    | ($scored | map(select(.branchMatches and .baseMatches and .currentEvidence)) | sort_by(.updatedAt // .createdAt // "") | reverse | .[0] // null) as $current
    | ($scored | map(select(.branchMatches and ((.mismatchReason // "") != ""))) | .[0] // null) as $mismatch
    | if $current != null then
        ($current.normalizedState) as $state
        | {
            schemaVersion: 1,
            classification:
              (if $state == "OPEN" then "current-open"
               elif $state == "MERGED" then "current-merged"
               elif $state == "CLOSED" then "historical-closed"
               else "unverifiable" end),
            issue: $issue,
            branch: $branch,
            baseBranch: $baseBranch,
            attemptId: (if $attemptId == "" then null else $attemptId end),
            linearState: (if $linearState == "" then null else $linearState end),
            reason:
              (if $state == "OPEN" then "open_current_pr"
               elif $state == "MERGED" then "merged_current_pr"
               elif $state == "CLOSED" and ($linearStateNorm | IN("backlog","todo","to do","open","reopened")) then "reopened_issue_closed_historical_pr"
               elif $state == "CLOSED" then "closed_unmerged_pr_not_launch_terminal"
               else "unknown_pr_state" end),
            checkedAt: (now | todateiso8601),
            selectedCandidate: $current,
            candidates: $scored
          }
      elif ($scored | length) == 0 then
        {
          schemaVersion: 1,
          classification: "none",
          issue: $issue,
          branch: $branch,
          baseBranch: $baseBranch,
          attemptId: (if $attemptId == "" then null else $attemptId end),
          reason: "no_pr_candidates",
          checkedAt: (now | todateiso8601),
          candidates: []
        }
      else
        {
          schemaVersion: 1,
          classification:
            (if (($scored | any(.normalizedState == "MERGED")) and (($mismatch.mismatchReason // "") != "")) then "historical-merged"
             elif ($scored | any(.normalizedState == "CLOSED")) then "historical-closed"
             else "unverifiable" end),
          issue: $issue,
          branch: $branch,
          baseBranch: $baseBranch,
          attemptId: (if $attemptId == "" then null else $attemptId end),
          reason: ($mismatch.mismatchReason // "no_current_candidate"),
          checkedAt: (now | todateiso8601),
          selectedCandidate: $mismatch,
          candidates: $scored
        }
      end'
}

wavemill_persist_attempt_reconciliation() {
  local issue="${1:-}" attempt_json="${2:-}" reconciliation_json="${3:-}" actor="${4:-pr-attempt-resolver}"
  [[ -n "$issue" && -n "${STATE_FILE:-}" && -f "${STATE_FILE:-}" ]] || return 0
  jq -e . >/dev/null 2>&1 <<<"${attempt_json:-null}" || attempt_json='null'
  jq -e . >/dev/null 2>&1 <<<"${reconciliation_json:-null}" || reconciliation_json='null'
  state_mutate "$STATE_FILE" '
    if .tasks[$issue] == null then . else
      .tasks[$issue].attempt = (if $attempt == null then (.tasks[$issue].attempt // null) else $attempt end)
      | .tasks[$issue].prReconciliation = (if $reconciliation == null then (.tasks[$issue].prReconciliation // null) else $reconciliation end)
      | .tasks[$issue].lifecycle.attempt = (if $attempt == null then (.tasks[$issue].lifecycle.attempt // null) else $attempt end)
      | .tasks[$issue].lifecycle.prReconciliation = (if $reconciliation == null then (.tasks[$issue].lifecycle.prReconciliation // null) else $reconciliation end)
      | .tasks[$issue].lifecycle.lastAttemptReconciledBy = $actor
      # Progress clocks stay separate (HOK-2972). This timestamp records
      # when reconciliation evidence was persisted. It is independent of
      # task progress and monitor liveness.
      | .tasks[$issue].lifecycle.lastAttemptReconciledAt = (now | todateiso8601)
      | .updated = (now | todateiso8601)
    end' \
    --arg issue "$issue" \
    --argjson attempt "$attempt_json" \
    --argjson reconciliation "$reconciliation_json" \
    --arg actor "$actor" >/dev/null 2>&1 || true
}

wavemill_record_fresh_launch_reconciliation() {
  local issue="${1:-}" slug="${2:-}" branch="${3:-}" worktree="${4:-}" linear_issue="${5:-}" status="${6:-}" phase="${7:-}" attempt_json="${8:-null}" reconciliation_json="${9:-null}" actor="${10:-fresh-launch-preflight}"
  local workflow_outcome="active" resource_disposition="verification-required"
  [[ -n "$issue" && -n "${STATE_FILE:-}" && -f "${STATE_FILE:-}" ]] || return 0
  jq -e . >/dev/null 2>&1 <<<"$attempt_json" || attempt_json='null'
  jq -e . >/dev/null 2>&1 <<<"$reconciliation_json" || reconciliation_json='null'
  case "$status" in
    merged) workflow_outcome="merged"; resource_disposition="released" ;;
    active) workflow_outcome="active"; resource_disposition="allocated" ;;
  esac
  state_mutate "$STATE_FILE" '
    (.tasks[$issue] // {}) as $existing
    | ($reconciliation.selectedCandidate // null) as $candidate
    | .tasks[$issue] = ($existing + {
        slug: $slug,
        branch: $branch,
        worktree: $worktree,
        status: $status,
        phase: $phase,
        linearIssueId: (if $linearIssue == "" then $issue else $linearIssue end),
        attempt: (if $attempt == null then ($existing.attempt // null) else $attempt end),
        prReconciliation: (if $reconciliation == null then ($existing.prReconciliation // null) else $reconciliation end),
        updated: (now | todateiso8601)
      })
    | .tasks[$issue].lifecycle = (($existing.lifecycle // {}) + {
        schemaVersion: 1,
        workflowOutcome: $workflowOutcome,
        resourceDisposition: $resourceDisposition,
        launchContract: (($existing.lifecycle.launchContract // {}) + {
          baseBranch: $baseBranch,
          session: $session,
          runEpoch: $runEpoch,
          remoteBranchDeletionPolicy: (($existing.lifecycle.launchContract.remoteBranchDeletionPolicy // {}) + {
            allowed: false,
            mode: "fresh-launch-preflight",
            reason: "no resources allocated by fresh-launch reconciliation",
            source: $actor
          })
        }),
        attempt: (if $attempt == null then ($existing.lifecycle.attempt // null) else $attempt end),
        prReconciliation: (if $reconciliation == null then ($existing.lifecycle.prReconciliation // null) else $reconciliation end)
      })
    | if $candidate != null then
        .tasks[$issue].pr = (($candidate.number // "") | tostring)
        | .tasks[$issue].lifecycle.deliveryEvidence = (($existing.lifecycle.deliveryEvidence // {}) + {
            prNumber: (($candidate.number // "") | tostring),
            prState: ($candidate.normalizedState // $candidate.state // ""),
            prBaseBranch: ($candidate.baseRefName // ""),
            prHeadSha: ($candidate.headRefOid // ""),
            prMergedAt: ($candidate.mergedAt // "")
          } | with_entries(select(.value != "")))
      else . end
    | .tasks[$issue].rehydration = {
        eligibility: (if $workflowOutcome == "merged" then "terminal" else "verification-required" end),
        reason: ($reconciliation.reason // $status),
        checkedAt: (now | todateiso8601),
        runEpoch: $runEpoch,
        actor: $actor
      }
    | .updated = (now | todateiso8601)' \
    --arg issue "$issue" --arg slug "$slug" --arg branch "$branch" --arg worktree "$worktree" \
    --arg linearIssue "$linear_issue" --arg status "$status" --arg phase "$phase" \
    --arg workflowOutcome "$workflow_outcome" --arg resourceDisposition "$resource_disposition" \
    --arg baseBranch "${BASE_BRANCH:-}" --arg session "${SESSION:-}" --arg runEpoch "${WAVEMILL_RUN_EPOCH:-${RUN_EPOCH:-}}" \
    --arg actor "$actor" --argjson attempt "$attempt_json" --argjson reconciliation "$reconciliation_json" >/dev/null 2>&1 || true
}

wavemill_pr_live_state() {
  local pr_number="${1:-}"
  [[ -n "$pr_number" ]] || return 1
  local cached_row
  if cached_row="$(wavemill_pr_cache_row_by_pr "$pr_number")"; then
    jq -c '{number, state, mergedAt, terminalState: (if .mergedAt != null then "MERGED" elif .state == "CLOSED" then "CLOSED" else .state end)}' <<<"$cached_row"
    return 0
  fi
  gh pr view "$pr_number" --json number,state,mergedAt --jq \
    '{number, state, mergedAt, terminalState: (if .mergedAt != null then "MERGED" elif .state == "CLOSED" then "CLOSED" else .state end)}' 2>/dev/null
}

wavemill_reconcile_terminal() {
  local lib_dir="${LIB_DIR:-}"
  if [[ -z "$lib_dir" && -n "${BASH_SOURCE[0]:-}" ]]; then
    lib_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd || true)"
  fi
  if [[ -n "$lib_dir" && -f "$lib_dir/terminal-reconciler.sh" ]]; then
    # shellcheck source=terminal-reconciler.sh
    source "$lib_dir/terminal-reconciler.sh" || return 0
    wavemill_reconcile_terminal "$@"
    return $?
  fi
  return 0
}

# ============================================================================
# GITHUB HELPERS
# ============================================================================

# Check whether a branch has any PR in GitHub, including closed or merged PRs.
# Returns 0 when a PR exists and 1 when no PR is found or GitHub cannot be
# queried. Callers use this as a guard before taking destructive cleanup paths.
check_pr_exists() {
  local branch="$1"
  local pr_number=""

  if [[ -z "$branch" ]]; then
    return 1
  fi

  local cached_rows
  if cached_rows="$(wavemill_pr_cache_rows_for_branch "$branch")"; then
    jq -e 'length > 0' <<<"$cached_rows" >/dev/null 2>&1
    return $?
  fi

  pr_number=$(gh pr list --head "$branch" --state all --json number --jq '.[0].number // empty' 2>/dev/null || echo "")
  [[ -n "$pr_number" ]]
}

# Read a field from the canonical startup routing artifact.
# Fallback chain: route.json -> model-suggestion.json shim -> default value.
#
# Canonical route.json contract (written by tools/route-task.ts):
#   {
#     planner,
#     coder,
#     reviewer,
#     planDepth,
#     codeDepth,
#     reviewRecommended,
#     routingMode,
#     neighborCount,
#     expectedSuccess,
#     constraints,
#     signals,
#     reasoning
#   }
#
# COMPAT: model-suggestion.json is a temporary coder-only shim for pre-HOK-1198
# consumers and pre-HOK-1197 startup sessions. New routing consumers should
# read route.json through this helper instead of reading the shim directly.
#
# Usage: read_route_json <session> <issue> <field> [default]
route_read_field() {
  local route_file="$1" field="$2" default_value="${3:-}"
  local value=""

  if [[ ! -f "$route_file" ]]; then
    return 1
  fi

  if ! jq -e '.' "$route_file" >/dev/null 2>&1; then
    return 2
  fi

  value=$(jq -r --arg field "$field" '
    if ($field | contains(".")) then
      ($field | split(".")) as $path | getpath($path) // empty
    else
      .[$field] // .provenance[$field] // empty
    end
  ' "$route_file" 2>/dev/null || true)
  if [[ -n "$value" ]]; then
    echo "$value"
    return 0
  fi

  echo "$default_value"
  return 0
}

write_json_artifact() {
  local target_path="$1"
  local tmp_file
  tmp_file="$(mktemp "${target_path}.tmp.XXXXXX")" || {
    echo "write_json_artifact: failed to allocate temp file for $target_path" >&2
    return 1
  }

  if ! cat > "$tmp_file"; then
    rm -f "$tmp_file"
    echo "write_json_artifact: failed to read JSON payload for $target_path" >&2
    return 1
  fi

  if ! jq -e . "$tmp_file" >/dev/null 2>&1; then
    rm -f "$tmp_file"
    echo "write_json_artifact: invalid JSON for $target_path" >&2
    return 1
  fi

  if ! mv "$tmp_file" "$target_path"; then
    rm -f "$tmp_file"
    echo "write_json_artifact: failed to move temp file into place for $target_path" >&2
    return 1
  fi
}

read_route_json() {
  local session="$1" issue="$2" field="$3" default_value="${4:-}"
  local route_file="/tmp/${session}-${issue}-route.json"
  local suggestion_file="/tmp/${session}-${issue}-model-suggestion.json"
  local value=""

  if value=$(route_read_field "$route_file" "$field" ""); then
    if [[ -n "$value" ]]; then
      echo "$value"
      return 0
    fi
  fi

  if [[ -f "$suggestion_file" ]]; then
    case "$field" in
      coder)
        value=$(jq -r '.recommendedModel // empty' "$suggestion_file" 2>/dev/null || true)
        if [[ -n "$value" ]]; then
          echo "$value"
          return 0
        fi
        ;;
    esac
  fi

  echo "$default_value"
}

find_expanded_route_artifact() {
  local feature_dir="$1"
  local route_file=""

  for route_file in \
    "$feature_dir/.post-expansion-route.json" \
    "$feature_dir/.expanded-route.json"; do
    if [[ -f "$route_file" ]]; then
      printf '%s\n' "$route_file"
      return 0
    fi
  done

  return 1
}

get_expansion_handshake_policy() {
  local repo_dir="$1"
  local cfg_policy=""

  cfg_policy=$(wavemill_load_config "$repo_dir" | jq -r '.mill.expansionHandshake.policy // "recover"' 2>/dev/null || echo "recover")
  case "$cfg_policy" in
    recover|block|warn)
      printf '%s\n' "$cfg_policy"
      ;;
    *)
      printf 'recover\n'
      ;;
  esac
}

get_expansion_handshake_timeout_seconds() {
  local repo_dir="$1"
  local cfg_timeout=""

  cfg_timeout=$(wavemill_load_config "$repo_dir" | jq -r '.mill.expansionHandshake.timeoutSeconds // 300' 2>/dev/null || echo "300")
  if [[ "$cfg_timeout" =~ ^[0-9]+$ ]] && (( cfg_timeout >= 1 )); then
    printf '%s\n' "$cfg_timeout"
  else
    printf '300\n'
  fi
}

validate_expanded_route_artifact() {
  local route_file="$1"

  [[ -n "$route_file" && -f "$route_file" ]] || return 1

  jq -e '
    type == "object"
    and (.coder | type == "string" and length > 0)
    and (.codeDepth | type == "string" and length > 0)
    and (.reviewer | type == "string" and length > 0)
    and ((.reviewMode // .reviewRecommended // "") | type == "string" and length > 0)
  ' "$route_file" >/dev/null 2>&1
}

mill_expansion_handshake_reason() {
  local feature_dir="$1"
  local packet_file="$feature_dir/task-packet.md"
  local route_file=""
  local packet_content=""

  if [[ -f "$packet_file" ]]; then
    packet_content=$(cat "$packet_file" 2>/dev/null || echo "")
  fi

  if is_task_packet "$packet_content"; then
    printf 'already-expanded\n'
    return 0
  fi

  route_file="$(find_expanded_route_artifact "$feature_dir" 2>/dev/null || true)"
  if [[ -n "$route_file" ]]; then
    if ! jq -e '.' "$route_file" >/dev/null 2>&1; then
      printf 'invalid-json\n'
      return 0
    fi
    if validate_expanded_route_artifact "$route_file"; then
      printf 'expanded-route-present\n'
      return 0
    fi
    printf 'missing-required-field\n'
    return 0
  fi

  printf 'missing\n'
  return 0
}

# HOK-3253: materialise an already-detailed issue as the local task packet,
# without an LLM. The controller (not the planning agent) owns local packet
# persistence: HOK-3220's planner trusted a detailed Linear description and
# wrote only plan.md, so the packet was regenerated after approval and the
# HOK-3099 guard correctly voided the approval.
#
# Content mirrors the native planner's materializeTaskPacketFromSelectedTask
# (shared/lib/native-agent/launch-planning.ts): "<title>\n\n<description>",
# trimmed, from the durable selected-task.json the launcher wrote. A raw
# (non-packet) description is left alone; it needs real expansion.
#
# Returns 0 when it wrote task-packet.md, 1 when nothing was written (packet
# already present, no selected-task.json, or the description is raw).
# Usage: task_inputs_materialize_detailed <feature_dir>
task_inputs_materialize_detailed() {
  local feature_dir="$1"
  local packet_file="$feature_dir/task-packet.md"
  local selected_task="$feature_dir/selected-task.json"
  local existing="" content="" tmp

  if [[ -f "$packet_file" ]]; then
    existing="$(cat "$packet_file" 2>/dev/null || true)"
    is_task_packet "$existing" && return 1
  fi
  [[ -f "$selected_task" ]] || return 1

  content="$(jq -r '
      [(.title // "" | tostring | gsub("^\\s+|\\s+$"; "")),
       (.description // "" | tostring | gsub("^\\s+|\\s+$"; ""))]
      | map(select(length > 0)) | join("\n\n")
    ' "$selected_task" 2>/dev/null || true)"
  [[ -n "$content" ]] || return 1
  is_task_packet "$content" || return 1

  tmp="$(mktemp "$feature_dir/.task-packet.md.tmp.XXXXXX" 2>/dev/null)" || return 1
  if ! printf '%s\n' "$content" > "$tmp" 2>/dev/null || ! mv "$tmp" "$packet_file" 2>/dev/null; then
    rm -f "$tmp"
    return 1
  fi
  return 0
}

route_lifecycle_route_id() {
  local route_file="$1"
  [[ -n "$route_file" && -f "$route_file" ]] || return 1

  jq -r '
    "coder=\(.coder // ""),codeDepth=\(.codeDepth // ""),reviewer=\(.reviewer // ""),reviewMode=\(.reviewMode // .reviewRecommended // "")"
  ' "$route_file" 2>/dev/null
}

router_log_verbose_enabled() {
  local raw="${WAVEMILL_ROUTER_LOG_VERBOSE:-}"
  raw="$(printf '%s' "$raw" | tr '[:upper:]' '[:lower:]')"
  case "$raw" in
    1|true|yes|on)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

route_summary_signature() {
  local route_file="$1"
  [[ -n "$route_file" && -f "$route_file" ]] || return 1

  local parts=() value
  value="$(jq -r '.planner // empty' "$route_file" 2>/dev/null || true)"
  [[ -n "$value" ]] && parts+=("planner=$value")
  value="$(jq -r '.planDepth // empty' "$route_file" 2>/dev/null || true)"
  [[ -n "$value" ]] && parts+=("planDepth=$value")
  value="$(jq -r '.coder // empty' "$route_file" 2>/dev/null || true)"
  [[ -n "$value" ]] && parts+=("coder=$value")
  value="$(jq -r '.codeDepth // empty' "$route_file" 2>/dev/null || true)"
  [[ -n "$value" ]] && parts+=("codeDepth=$value")
  value="$(jq -r '.reviewer // empty' "$route_file" 2>/dev/null || true)"
  [[ -n "$value" ]] && parts+=("reviewer=$value")
  value="$(jq -r '.reviewMode // .reviewRecommended // empty' "$route_file" 2>/dev/null || true)"
  [[ -n "$value" ]] && parts+=("reviewMode=$value")
  value="$(jq -r '.signals.taskType // .provenance.signalVector.taskType // empty' "$route_file" 2>/dev/null || true)"
  [[ -n "$value" ]] && parts+=("taskType=$value")
  value="$(jq -r '.signals.complexityScore // .provenance.signalVector.complexityScore // empty' "$route_file" 2>/dev/null || true)"
  [[ -n "$value" ]] && parts+=("complexity=$value")
  value="$(jq -r '.signals.complexityBand // .provenance.signalVector.complexityBand // empty' "$route_file" 2>/dev/null || true)"
  [[ -n "$value" ]] && parts+=("band=$value")
  value="$(jq -r '(.signals.riskFlags // .provenance.signalVector.riskFlags // []) | if type == "array" then join("|") else tostring end' "$route_file" 2>/dev/null || true)"
  [[ -n "$value" ]] && parts+=("riskFlags=$value")
  value="$(jq -r '.signals.suspiciousZero // .provenance.signalVector.suspiciousZero // false' "$route_file" 2>/dev/null || true)"
  [[ "$value" == "true" ]] && parts+=("suspiciousZero=true")

  local IFS=", "
  printf '%s\n' "${parts[*]}"
}

route_summary_mode_tag() {
  local route_file="$1"
  [[ -n "$route_file" && -f "$route_file" ]] || return 1

  local mode
  mode="$(jq -r '.provenance.routerMode // .routerMode // .routingMode // empty' "$route_file" 2>/dev/null || true)"
  case "$mode" in
    constrained|survival)
      printf '[mode=%s] ' "$mode"
      ;;
    *)
      printf ''
      ;;
  esac
}

log_router_route_summary() {
  local issue="$1" route_file="$2"
  [[ -n "$issue" && -n "$route_file" && -f "$route_file" ]] || return 0

  local signature mode_tag key
  signature="$(route_summary_signature "$route_file" 2>/dev/null || true)"
  [[ -n "$signature" ]] || return 0
  mode_tag="$(route_summary_mode_tag "$route_file" 2>/dev/null || true)"
  key="${issue}|${mode_tag}${signature}"
  if [[ "${_WAVEMILL_LAST_ROUTE_SUMMARY_KEY:-}" == "$key" ]]; then
    return 0
  fi
  _WAVEMILL_LAST_ROUTE_SUMMARY_KEY="$key"
  log "info" "[$issue] [router] ${mode_tag}${signature}"
}

log_route_lifecycle() {
  local event="$1"
  shift || true

  if ! router_log_verbose_enabled; then
    case "$event" in
      bootstrap_assigned|expanded_assigned|expansion_cache_hit|execution_active)
        return 0
        ;;
    esac
  fi

  local line="route.lifecycle: event=${event}"
  local token
  for token in "$@"; do
    [[ -n "$token" ]] || continue
    line+=" ${token}"
  done
  log "info" "$line"
}

emit_execution_active_route() {
  local feature_dir="$1" issue="$2"
  local routing_file="$feature_dir/.routing-complete"
  local bootstrap_file="$feature_dir/.initial-route.json"
  local expanded_file=""
  local active_route="" bootstrap_route="" expanded_route="" route_changed="" source=""

  [[ -f "$routing_file" ]] || return 0
  active_route="$(route_lifecycle_route_id "$routing_file" 2>/dev/null || true)"
  [[ -n "$active_route" ]] || return 0

  if [[ -f "$bootstrap_file" ]]; then
    bootstrap_route="$(route_lifecycle_route_id "$bootstrap_file" 2>/dev/null || true)"
  fi

  expanded_file="$(find_expanded_route_artifact "$feature_dir" 2>/dev/null || true)"
  if [[ -n "$expanded_file" ]]; then
    expanded_route="$(route_lifecycle_route_id "$expanded_file" 2>/dev/null || true)"
  fi

  route_changed="false"
  if [[ -n "$bootstrap_route" && "$bootstrap_route" != "$active_route" ]]; then
    route_changed="true"
  fi

  source="bootstrap"
  if [[ -n "$expanded_route" ]]; then
    if [[ "$expanded_route" == "$active_route" ]]; then
      if [[ -n "$bootstrap_route" && "$bootstrap_route" == "$active_route" ]]; then
        source="preserved"
      else
        source="expanded"
      fi
    else
      source="preserved"
    fi
  fi

  log_router_route_summary "$issue" "$routing_file"
  log_route_lifecycle "execution_active" \
    "issue=$issue" \
    "route=\"$active_route\"" \
    "route_changed=$route_changed" \
    "source=$source"
}

ensure_phase_config_state_file() {
  local feature_dir="$1"
  local config_file="$feature_dir/.phase-config.json"

  if [[ -f "$config_file" ]] && jq empty "$config_file" >/dev/null 2>&1; then
    return 0
  fi

  mkdir -p "$feature_dir"
  cat > "$config_file" <<'EOF'
{
  "planning": {
    "model": "",
    "agent": "",
    "depth": ""
  },
  "coding": {
    "model": "",
    "agent": "",
    "depth": ""
  },
  "review": {
    "model": "",
    "agent": "",
    "mode": ""
  },
  "resolvedAt": "",
  "forceModel": null
}
EOF
}

sync_challenger_shared_route_from_primary() {
  local routing_file="$1" issue="$2" state_file="$3" challenge_intent_file="$4" challenge_side="$5"
  [[ "$challenge_side" == "challenger" ]] || return 0
  [[ -n "$routing_file" && -f "$routing_file" && -n "$state_file" && -f "$state_file" ]] || return 0
  [[ -n "$challenge_intent_file" && -f "$challenge_intent_file" ]] || return 0

  local selected_stage primary_issue root_issue
  selected_stage="$(jq -r --arg side "$challenge_side" '
    def nz(a; b): if ((a // "") == "") then b else a end;
    (.[$side] // {}) as $sideObj
    | (nz(.selectedStage; nz(.challengeStage; $sideObj.challengeStage)) | tostring | ascii_downcase) as $raw
    | if   $raw == "plan" or $raw == "planning" or $raw == "planner" then "plan"
      elif $raw == "review" or $raw == "reviewer" then "review"
      elif $raw == "implementation" or $raw == "coding" or $raw == "coder" then "implementation"
      else "" end
  ' "$challenge_intent_file" 2>/dev/null || true)"
  case "$selected_stage" in
    plan|implementation|review) ;;
    *) return 0 ;;
  esac

  # Fallback when the pair ID is unrecorded: the base issue of a challenger task ID.
  root_issue="$(task_identity_parse "$issue" | cut -f2 || true)"
  primary_issue="$(jq -r --arg issue "$issue" --arg root "${root_issue:-$issue}" '
    (.tasks[$issue].challengePairId // "") as $pair
    | if ($pair != "" and $pair != $issue and (.tasks[$pair]? != null)) then $pair
      elif ($root != $issue) and (.tasks[$root]? != null) then $root
      else "" end
  ' "$state_file" 2>/dev/null || true)"
  if [[ -z "$primary_issue" || "$primary_issue" == "null" ]]; then
    log "warn" "challenger expanded route invalid: primary finalized route unavailable for $issue"
    return 1
  fi

  local primary_planner primary_coder primary_reviewer primary_plan_depth primary_code_depth primary_review_mode
  primary_planner="$(jq -r --arg issue "$primary_issue" '.tasks[$issue].plannerModel // ""' "$state_file" 2>/dev/null || true)"
  primary_coder="$(jq -r --arg issue "$primary_issue" '.tasks[$issue].coderModel // ""' "$state_file" 2>/dev/null || true)"
  primary_reviewer="$(jq -r --arg issue "$primary_issue" '.tasks[$issue].reviewerModel // ""' "$state_file" 2>/dev/null || true)"
  primary_plan_depth="$(jq -r --arg issue "$primary_issue" '.tasks[$issue].planDepth // ""' "$state_file" 2>/dev/null || true)"
  primary_code_depth="$(jq -r --arg issue "$primary_issue" '.tasks[$issue].codeDepth // ""' "$state_file" 2>/dev/null || true)"
  primary_review_mode="$(jq -r --arg issue "$primary_issue" '.tasks[$issue].reviewMode // ""' "$state_file" 2>/dev/null || true)"

  case "$selected_stage" in
    plan)
      if [[ -z "$primary_coder" || -z "$primary_reviewer" ]]; then
        log "warn" "challenger expanded route invalid: primary coding/review route unavailable for $issue"
        return 1
      fi
      ;;
    implementation)
      if [[ -z "$primary_planner" || -z "$primary_reviewer" ]]; then
        log "warn" "challenger expanded route invalid: primary planning/review route unavailable for $issue"
        return 1
      fi
      ;;
    review)
      if [[ -z "$primary_planner" || -z "$primary_coder" ]]; then
        log "warn" "challenger expanded route invalid: primary planning/coding route unavailable for $issue"
        return 1
      fi
      ;;
  esac

  if ! state_mutate "$routing_file" \
    'def nz(a; b): if ((a // "") == "") then b else a end;
     if $stage == "plan" then
       .coder = $coder
       | .codeDepth = nz($codeDepth; .codeDepth)
       | .reviewer = $reviewer
       | .reviewMode = nz($reviewMode; nz(.reviewMode; .reviewRecommended))
       | .reviewRecommended = .reviewMode
     elif $stage == "implementation" then
       .planner = $planner
       | .planDepth = nz($planDepth; .planDepth)
       | .reviewer = $reviewer
       | .reviewMode = nz($reviewMode; nz(.reviewMode; .reviewRecommended))
       | .reviewRecommended = .reviewMode
     elif $stage == "review" then
       .planner = $planner
       | .planDepth = nz($planDepth; .planDepth)
       | .coder = $coder
       | .codeDepth = nz($codeDepth; .codeDepth)
     else . end
     | .challengeSharedRouteApplied = true
     | .challengeSharedRouteSource = {
         primaryIssue: $primaryIssue,
         selectedStage: $stage,
         appliedAt: (now | todateiso8601)
       }' \
    --arg stage "$selected_stage" \
    --arg primaryIssue "$primary_issue" \
    --arg planner "$primary_planner" \
    --arg coder "$primary_coder" \
    --arg reviewer "$primary_reviewer" \
    --arg planDepth "$primary_plan_depth" \
    --arg codeDepth "$primary_code_depth" \
    --arg reviewMode "$primary_review_mode"; then
    log "warn" "challenger expanded route invalid: failed to sync primary shared route for $issue"
    return 1
  fi

  local divergence
  divergence="$(jq -r \
    --arg stage "$selected_stage" \
    --arg planner "$primary_planner" \
    --arg coder "$primary_coder" \
    --arg reviewer "$primary_reviewer" \
    --arg planDepth "$primary_plan_depth" \
    --arg codeDepth "$primary_code_depth" \
    --arg reviewMode "$primary_review_mode" \
    'def mismatch(name; actual; expected):
       if expected != "" and ((actual // "") != expected) then name else empty end;
     [
       if $stage == "plan" then
         mismatch("coder"; .coder; $coder),
         mismatch("codeDepth"; .codeDepth; $codeDepth),
         mismatch("reviewer"; .reviewer; $reviewer),
         mismatch("reviewMode"; (.reviewMode // .reviewRecommended // ""); $reviewMode)
       elif $stage == "implementation" then
         mismatch("planner"; .planner; $planner),
         mismatch("planDepth"; .planDepth; $planDepth),
         mismatch("reviewer"; .reviewer; $reviewer),
         mismatch("reviewMode"; (.reviewMode // .reviewRecommended // ""); $reviewMode)
       elif $stage == "review" then
         mismatch("planner"; .planner; $planner),
         mismatch("planDepth"; .planDepth; $planDepth),
         mismatch("coder"; .coder; $coder),
         mismatch("codeDepth"; .codeDepth; $codeDepth)
       else empty end
     ] | join(",")' "$routing_file" 2>/dev/null || true)"
  if [[ -n "$divergence" && "$divergence" != "null" ]]; then
    log "warn" "challenger expanded route invalid: shared route still diverges for $issue ($divergence)"
    return 1
  fi

  log_route_lifecycle "challenge_shared_route_synced" "issue=$issue" "primary=$primary_issue" "stage=$selected_stage"
  return 0
}

# HOK-3156: true when a stage result file records a stage that has executed
# (or is executing). A stage that ran keeps the route it ran with; re-routing
# must never rewrite its recorded model.
executed_stage_result_present() {
  local result_file="$1"
  [[ -n "$result_file" && -f "$result_file" ]] || return 1
  jq -e '(.status // "") as $s | ["running","awaiting_user","completed","failed"] | index($s) != null' \
    "$result_file" >/dev/null 2>&1
}

# HOK-3511: the one shell writer of .phase-config.json stage blocks. Wraps
# `recovery-contract.ts write` (writePersistedContract), which derives agent
# and provider from each stage's model with the repo's effective registry —
# shell callers pass models only, never an agent or provider. Prints the
# per-stage JSON ({stages: {planning|coding|review: {model, agent?, provider?,
# selectedAt, refusal?}}}).
#
# Usage: phase_config_write_stages <feature_dir> [write flags...]
#   e.g. --planner M --plan-depth D --coder M --code-depth D --reviewer M \
#        --review-mode X --challenge-side S --skip-stages plan,implementation \
#        --keep-selected-at --reset --replace --force-model X \
#        --override-source challenge --pair-id P --side S --reason R
phase_config_write_stages() {
  local feature_dir="${1:?phase_config_write_stages requires a feature dir}"
  shift
  wavemill_run_tool "recovery-contract.ts" write \
    --feature-dir="$feature_dir" --repo="${REPO_DIR:-$PWD}" --json "$@"
}

# HOK-3309: wavemill_held_details_from_queue_plan <queue_plan_json>
# Derives the { id -> { reason, detail } } hold map the gate consumes from
# the queue plan JSON the picker was rendered against. The plan already
# carries the held list; this helper is the consumer-side projection so the
# gate does not depend on the picker retaining local state across frames.
wavemill_held_details_from_queue_plan() {
  local queue_plan="${1:-}"
  if [[ -z "$queue_plan" ]]; then
    printf '%s' '{}'
    return 0
  fi
  local out
  out=$(jq -c '(.held // []) | map({(.id): {reason: .reason, detail: (.detail // {})}}) | add // {}' <<<"$queue_plan" 2>/dev/null)
  if [[ -z "$out" ]]; then
    printf '%s' '{}'
  else
    printf '%s' "$out"
  fi
}

# HOK-3309: wavemill_hold_share_line <info_json>
# Renders the "is held: …" suffix for a gate prompt or refusal log. Reads
# { reason, detail } from the picker's hold map so the same wording appears
# in the picker, the gate prompt and the command-file refusal line.
wavemill_hold_share_line() {
  local info="${1:-}"
  [[ -n "$info" ]] || { printf 'held'; return 0; }
  local detail files_len first_file="" extra="" peer="" prnum=""
  detail=$(jq -c '.detail // {}' <<<"$info" 2>/dev/null || printf '{}')
  files_len=$(jq -r '(.files // []) | length' <<<"$detail" 2>/dev/null || printf '0')
  peer=$(jq -r '.taskId // ""' <<<"$detail" 2>/dev/null || printf '')
  prnum=$(jq -r '.prNumber // empty' <<<"$detail" 2>/dev/null || printf '')
  if (( files_len > 0 )); then
    first_file=$(jq -r '(.files | sort | .[0])' <<<"$detail" 2>/dev/null || printf '')
    if (( files_len > 1 )); then
      extra=" (+$((files_len - 1)) more)"
    fi
  fi
  if [[ -n "$first_file" && -n "$peer" ]]; then
    if [[ -n "$prnum" ]]; then
      printf 'shares %s%s with %s (PR #%s)' "$first_file" "$extra" "$peer" "$prnum"
    else
      printf 'shares %s%s with %s' "$first_file" "$extra" "$peer"
    fi
  elif [[ -n "$peer" ]]; then
    if [[ -n "$prnum" ]]; then
      printf 'conflicts with %s (PR #%s)' "$peer" "$prnum"
    else
      printf 'conflicts with %s' "$peer"
    fi
  else
    local reason
    reason=$(jq -r '.reason // "held"' <<<"$info" 2>/dev/null || printf 'held')
    printf '%s' "$reason"
  fi
}

# HOK-3309: wavemill_gate_held_selection <mode> <force> <id...>
#   mode:  interactive | command-file
#   force: 0 | 1  (meaningful only in command-file mode)
#
# Reads the hold map from the env var WAVEMILL_HELD_DETAILS_JSON (the
# GROUPED_HELD_DETAILS_JSON the picker publishes) and splits the selection
# into "free" (unheld) and "held" IDs.
#
# - In interactive mode a held selection prints one line per held ID and a
#   single default-No question; `y`/`yes` accepts the IDs named in this
#   prompt and `y!` accepts every hold in the batch. Anything else, empty
#   input, or EOF drops the held IDs.
# - In command-file mode a held selection is refused with a logged reason
#   unless `force` is 1; no read from stdin is attempted.
#
# Writes approved IDs (free then held, preserving operator order) on stdout,
# one per line. When the env var WAVEMILL_GATE_OVERRIDES_FILE names a path
# the gate appends one JSON line per approved held ID with { issue, source,
# answer, at, holdReason, files, conflictIssue, conflictPr } to that file
# (overrides are lost with stdout when the caller captures through a
# subshell, so the file is the durable seam across shell boundaries).
wavemill_gate_held_selection() {
  local mode="${1:?mode required}"
  local force="${2:?force required}"
  shift 2
  local -a ids=("$@")
  # Empty/unset hold map defaults to the empty JSON object; inlining the
  # default via parameter expansion would misparse the literal object.
  local held_json="${WAVEMILL_HELD_DETAILS_JSON:-}"
  [[ -n "$held_json" ]] || held_json='{}'
  local overrides_file="${WAVEMILL_GATE_OVERRIDES_FILE:-}"
  [[ -n "$overrides_file" ]] && : > "$overrides_file"

  [[ "$mode" == "interactive" || "$mode" == "command-file" ]] || return 2

  # Partition selection into free/held while preserving order.
  local -a free_ids=() held_ids=()
  local id info
  for id in "${ids[@]}"; do
    info=$(jq -c --arg id "$id" '.[$id] // empty' <<<"$held_json" 2>/dev/null || printf '')
    if [[ -n "$info" ]]; then
      held_ids+=("$id")
    else
      free_ids+=("$id")
    fi
  done

  # No held IDs — fast path emits everything in order.
  if (( ${#held_ids[@]} == 0 )); then
    for id in "${ids[@]}"; do printf '%s\n' "$id"; done
    return 0
  fi

  declare -A answer_by_id=()
  local -a approved_held=()
  local h share_line

  if [[ "$mode" == "command-file" ]]; then
    for h in "${held_ids[@]}"; do
      info=$(jq -c --arg id "$h" '.[$id] // empty' <<<"$held_json" 2>/dev/null || printf '')
      share_line="$(wavemill_hold_share_line "$info")"
      if [[ "$force" == "1" ]]; then
        approved_held+=("$h")
        answer_by_id["$h"]="--force"
      else
        if declare -F log_warn >/dev/null 2>&1; then
          log_warn "[launch-refusal] $h is held: $share_line — re-issue with --force to override"
        else
          printf '[launch-refusal] %s is held: %s — re-issue with --force to override\n' "$h" "$share_line" >&2
        fi
      fi
    done
  else
    # Interactive mode: print the list once, then one default-No question.
    # Prompt text goes to stderr so callers can capture approved IDs from
    # stdout alone. The user sees stderr on the same terminal either way.
    for h in "${held_ids[@]}"; do
      info=$(jq -c --arg id "$h" '.[$id] // empty' <<<"$held_json" 2>/dev/null || printf '')
      share_line="$(wavemill_hold_share_line "$info")"
      if (( ${#held_ids[@]} == 1 )); then
        printf '%s is held: %s. Launch anyway? [y/N]\n' "$h" "$share_line" >&2
      else
        printf '%s is held: %s\n' "$h" "$share_line" >&2
      fi
    done
    if (( ${#held_ids[@]} > 1 )); then
      printf 'Launch anyway? [y/N/y!]\n' >&2
    fi
    local answer=""
    read -r answer || answer=""
    local accept="no"
    case "$answer" in
      y|Y|yes|Yes|YES) accept="y" ;;
      "y!"|"Y!") accept="y!" ;;
      *) accept="no" ;;
    esac
    if [[ "$accept" != "no" ]]; then
      for h in "${held_ids[@]}"; do
        approved_held+=("$h")
        answer_by_id["$h"]="$accept"
      done
    else
      for h in "${held_ids[@]}"; do
        if declare -F log >/dev/null 2>&1; then
          log "info" "[launch-override] declined $h"
        else
          printf '[launch-override] declined %s\n' "$h" >&2
        fi
      done
    fi
  fi

  # Build approved set and emit in operator order.
  local approved_list=""
  for h in "${approved_held[@]}"; do approved_list+=" $h "; done
  for id in "${ids[@]}"; do
    local is_free=false
    local f
    for f in "${free_ids[@]}"; do
      [[ "$f" == "$id" ]] && { is_free=true; break; }
    done
    if [[ "$is_free" == "true" ]]; then
      printf '%s\n' "$id"
    elif [[ "$approved_list" == *" $id "* ]]; then
      printf '%s\n' "$id"
    fi
  done

  # Record one override line per approved held ID. Overrides go to the file
  # named by WAVEMILL_GATE_OVERRIDES_FILE (the caller owns its lifetime) so
  # the gate's side effects survive a subshell capture of stdout.
  if (( ${#approved_held[@]} > 0 )) && [[ -n "$overrides_file" ]]; then
    local now_iso
    now_iso="$(date -u +'%Y-%m-%dT%H:%M:%SZ')"
    for h in "${approved_held[@]}"; do
      info=$(jq -c --arg id "$h" '.[$id] // {}' <<<"$held_json" 2>/dev/null || printf '{}')
      [[ -n "$info" ]] || info='{}'
      local override
      override=$(jq -cn \
        --arg issue "$h" \
        --arg source "$mode" \
        --arg answer "${answer_by_id[$h]}" \
        --arg at "$now_iso" \
        --argjson info "$info" \
        '{
          issue: $issue,
          source: $source,
          answer: $answer,
          at: $at,
          holdReason: ($info.reason // ""),
          files: ($info.detail.files // []),
          conflictIssue: ($info.detail.taskId // null),
          conflictPr: ($info.detail.prNumber // null)
        }')
      printf '%s\n' "$override" >> "$overrides_file"
    done
  fi
  return 0
}

# HOK-3309: wavemill_record_launch_override <feature_dir> <override_json>
# Persists the override to the feature dir's .launch-override.json and
# appends a `launch-override` operator event. Event-write failures are logged
# but never suppress the contract write (the plan's failure-handling rule).
wavemill_record_launch_override() {
  local feature_dir="${1:?feature_dir required}"
  local override_json="${2:?override_json required}"
  local issue
  issue="$(jq -r '.issue // empty' <<<"$override_json" 2>/dev/null || printf '')"
  [[ -n "$issue" ]] || return 1
  task_dir_ensure "$feature_dir" || return 1
  printf '%s\n' "$override_json" > "$feature_dir/.launch-override.json"
  local detail
  detail="$(jq -r '"\(.source) \(.answer) \(.holdReason)"' <<<"$override_json" 2>/dev/null || printf 'launch-override')"
  if declare -F operator_event_record >/dev/null 2>&1; then
    if ! operator_event_record "$feature_dir" "launch-override" "$issue" "$detail" 2>/tmp/wavemill-launch-override-err.$$; then
      local err
      err="$(cat /tmp/wavemill-launch-override-err.$$ 2>/dev/null || printf '')"
      rm -f /tmp/wavemill-launch-override-err.$$ 2>/dev/null || true
      if declare -F log_warn >/dev/null 2>&1; then
        log_warn "[launch-override] event record failed for $issue: $err"
      else
        printf '[launch-override] event record failed for %s: %s\n' "$issue" "$err" >&2
      fi
    fi
    rm -f /tmp/wavemill-launch-override-err.$$ 2>/dev/null || true
  fi
  return 0
}

# HOK-3156 fail-closed check: after a challenge arm's route is written, assert
# it still differs from its sibling in exactly the varied stage. The sibling is
# read from its own .routing-complete when that arm exists on disk, otherwise
# from its sealed side of the intent. Prints the drifted dimensions (comma
# separated) and returns 3 on drift; returns 0 when the pair is one-variable or
# the check cannot run (missing tooling/inputs never invent a drift).
#
# Usage: challenge_route_drift_check <routing_file> <issue> <side> <intent_file> [state_file]
challenge_route_drift_check() {
  local routing_file="$1" issue="$2" side="$3" intent_file="$4" state_file="${5:-}"
  [[ -n "$side" && -n "$intent_file" && -f "$intent_file" && -f "$routing_file" ]] || return 0
  [[ -n "${TOOLS_DIR:-}" && -f "$TOOLS_DIR/check-challenge-route.ts" ]] || return 0

  local sibling_side sibling_issue="" sibling_routing=""
  if [[ "$side" == "primary" ]]; then
    sibling_side="challenger"
    sibling_issue="$(task_identity_challenger_key "$issue")"
  else
    sibling_side="primary"
    sibling_issue="$(task_identity_parse "$issue" | cut -f2 || true)"
    [[ -n "$sibling_issue" ]] || return 0
  fi
  if [[ -n "$state_file" && -f "$state_file" ]]; then
    local sibling_dir
    sibling_dir="$(jq -r --arg i "$sibling_issue" '
      (.tasks[$i] // {}) as $t
      | if (($t.worktree // "") != "" and ($t.slug // "") != "")
        then "\($t.worktree)/features/\($t.slug)" else "" end' "$state_file" 2>/dev/null || true)"
    if [[ -n "$sibling_dir" && -f "$sibling_dir/.routing-complete" ]]; then
      sibling_routing="$sibling_dir/.routing-complete"
    fi
  fi

  local -a args=(--intent "$intent_file" "--${side}-routing" "$routing_file" --repo-dir "${REPO_DIR:-$PWD}")
  [[ -n "$sibling_routing" ]] && args+=("--${sibling_side}-routing" "$sibling_routing")
  local out rc=0
  out="$(wavemill_run_tool "check-challenge-route.ts" "${args[@]}" 2>/dev/null)" || rc=$?
  if [[ "$rc" -eq 3 ]]; then
    jq -r '(.driftedFields // []) | join(",")' <<<"$out" 2>/dev/null || true
    return 3
  fi
  return 0
}

# HOK-3811: the one reader of stageRoutes.<role>.executed from the route-record
# artifact (post-expansion then initial).  Returns the model on stdout, empty
# string when no stageRoutes are present (pre-HOK-3363 feature dir).
# Exits non-zero and prints nothing on malformed JSON or inconsistent record.
route_record_executed_model() {
  local feature_dir="$1" role="$2"
  declare -F wavemill_run_tool >/dev/null 2>&1 || return 0
  wavemill_run_tool "read-route-record.ts" "$feature_dir" "$role" 2>/dev/null
}

apply_expanded_route_if_present() {
  local feature_dir="$1" issue="$2" slug="$3" worktree_dir="$4" state_file="${5:-${STATE_FILE:-}}"
  local route_file routing_file planner_model plan_depth coder_model code_depth reviewer_model review_mode
  local active_route="" bootstrap_route="" expanded_route="" route_changed="false" source="expanded"
  local challenge_intent_file="" challenge_intent_tmp="" challenge_side=""
  local record_planner="" record_coder="" record_reviewer=""

  route_file="$(find_expanded_route_artifact "$feature_dir" 2>/dev/null || true)"
  [[ -n "$route_file" ]] || return 0

  if ! jq -e '.' "$route_file" >/dev/null 2>&1; then
    log "warn" "expanded route invalid: $route_file (malformed JSON)"
    active_route="$(route_lifecycle_route_id "$feature_dir/.routing-complete" 2>/dev/null || true)"
    log_route_lifecycle "expansion_failed" "issue=$issue" "reason=invalid_artifact" "active_route=\"${active_route}\""
    return 1
  fi

  if ! validate_expanded_route_artifact "$route_file"; then
    log "warn" "expanded route invalid: $route_file (missing required execution fields)"
    active_route="$(route_lifecycle_route_id "$feature_dir/.routing-complete" 2>/dev/null || true)"
    log_route_lifecycle "expansion_failed" "issue=$issue" "reason=invalid_artifact" "active_route=\"${active_route}\""
    return 1
  fi

  routing_file="$feature_dir/.routing-complete"

  if [[ -f "$routing_file" && ! -f "$feature_dir/.initial-route.json" ]]; then
    cp "$routing_file" "$feature_dir/.initial-route.json"
  fi

  if [[ ! -f "$routing_file" ]]; then
    printf '{}\n' | write_json_artifact "$routing_file"
  fi

  for candidate in "$feature_dir/challenge-intent.json" "$feature_dir/.challenge-intent.json"; do
    if [[ -f "$candidate" ]] && jq -e . "$candidate" >/dev/null 2>&1; then
      challenge_intent_file="$candidate"
      break
    fi
  done
  if [[ -z "$challenge_intent_file" && -n "$state_file" && -f "$state_file" ]]; then
    # Newer launches persist the canonical execution intent; startup launches
    # persist its projected challengeIntent.  Both carry expectedRoute and are
    # valid inputs for retaining the arm selected before expansion.
    # allow-task-field: legacy challengeIntent fallback for pre-challengeExecutionIntent state files
    if jq -e --arg issue "$issue" '(.tasks[$issue].challengeIntent? // .tasks[$issue].challengeExecutionIntent? // empty)' "$state_file" >/dev/null 2>&1; then
      challenge_intent_tmp="$(mktemp "${TMPDIR:-/tmp}/wavemill-challenge-intent.XXXXXX")"
      # allow-task-field: legacy challengeIntent fallback for pre-challengeExecutionIntent state files
      jq --arg issue "$issue" '(.tasks[$issue].challengeIntent? // .tasks[$issue].challengeExecutionIntent? // empty)' "$state_file" > "$challenge_intent_tmp" 2>/dev/null || true
      if [[ -s "$challenge_intent_tmp" ]] && jq -e . "$challenge_intent_tmp" >/dev/null 2>&1; then
        challenge_intent_file="$challenge_intent_tmp"
      fi
    fi
  fi
  if [[ -n "$challenge_intent_file" ]]; then
    local issue_is_challenger=false
    task_identity_is_challenger "$issue" && issue_is_challenger=true
    challenge_side="$(jq -r --argjson isChallenger "$issue_is_challenger" '
      if $isChallenger then "challenger"
      elif (.primary.pairId // .pairId // "") != "" then "primary"
      else empty end
    ' "$challenge_intent_file" 2>/dev/null || true)"
  fi

  # HOK-3156 fix #2: a stage that already executed keeps the route it ran
  # with. Planning has normally completed by the plan→code handoff, so the
  # router may still move coder/reviewer for a solo task but never rewrites
  # the planner after the fact.
  local planning_result_file="" coding_result_file="" executed_stages=""
  if executed_stage_result_present "$feature_dir/.planning-result.json"; then
    planning_result_file="$feature_dir/.planning-result.json"
    executed_stages="plan"
  fi
  if executed_stage_result_present "$feature_dir/.coding-result.json"; then
    coding_result_file="$feature_dir/.coding-result.json"
    executed_stages="${executed_stages:+$executed_stages,}implementation"
  fi

  # HOK-3811: read each role's executed model from the route-record artifact.
  # Empty when no stageRoutes present (pre-HOK-3363 feature dir; null fallback).
  # Non-zero from route_record_executed_model means an inconsistent record
  # (overrides present with executed empty) — fail-closed so apply does not
  # silently drop the overrides it was supposed to honour.
  local record_role
  for record_role in planner coder reviewer; do
    local record_value
    if ! record_value="$(route_record_executed_model "$feature_dir" "$record_role" 2>/dev/null)"; then
      log "warn" "expanded route invalid: $route_file (route record for $record_role is inconsistent — overrides present without executed model)"
      active_route="$(route_lifecycle_route_id "$feature_dir/.routing-complete" 2>/dev/null || true)"
      log_route_lifecycle "expansion_failed" "issue=$issue" "reason=record_inconsistent" "active_route=\"${active_route}\""
      return 1
    fi
    case "$record_role" in
      planner)  record_planner="$record_value" ;;
      coder)    record_coder="$record_value" ;;
      reviewer) record_reviewer="$record_value" ;;
    esac
  done

  if ! state_mutate "$routing_file" \
    '# nz: first argument unless it is null/empty string, else the fallback.
     # jq "//" only rejects null and false, so "" would otherwise win.
     def nz(a; b): if ((a) // "") == "" then (b) else (a) end;
     # Both persisted intent schemas are accepted here.  The projection schema
     # (challenge-execution-contract.ts) carries challengeStage and a per-side
     # expectedRoute; the envelope schema (challenge-mode.ts) carries
     # selectedStage and per-side {planner,coder,reviewer}:{model,agent}.
     # Reading only one of them silently degrades to a no-op merge, which is
     # how selected challenge arms were being replaced by the expanded route.
     def stage_of($intentObj; $sideObj):
       (nz($intentObj.challengeStage;
           nz($intentObj.selectedStage; $sideObj.challengeStage)) | tostring | ascii_downcase) as $raw
       | if   $raw == "plan"   or $raw == "planning" or $raw == "planner" then "plan"
         elif $raw == "review" or $raw == "reviewer" then "review"
         elif $raw == "implementation" or $raw == "coding" or $raw == "coder" then "implementation"
         else "" end;
     # A route field as recorded, with the legacy reviewRecommended alias.
     def route_field($obj; $f):
       if $f == "reviewMode" then nz($obj.reviewMode; ($obj.reviewRecommended // ""))
       else ($obj[$f] // "") end;
     def expected_of($sideObj):
       nz($sideObj.expectedRoute;
          { planner:  ($sideObj.planner.model  // ""),
            coder:    ($sideObj.coder.model    // ""),
            reviewer: ($sideObj.reviewer.model // ""),
            planDepth: "", codeDepth: "", reviewMode: "" });
     . as $base
     | $route[0] as $route
     | ($intent[0]? // null) as $intentObj
     | ($side // "") as $sideName
     | ($base + $route) as $rawEffective
     # HOK-3811: apply route-record executed models as overrides of the expanded
     # route'"'"'s top-level fields.  Empty args = pre-HOK-3363 feature dir;
     # the null-fallback keeps $rawEffective unchanged in that case.
     | ($rawEffective
        | (if $recordCoder    != "" then .coder    = $recordCoder    else . end)
        | (if $recordPlanner  != "" then .planner  = $recordPlanner  else . end)
        | (if $recordReviewer != "" then .reviewer = $recordReviewer else . end)) as $recordEffective
     # HOK-3811 / HOK-3156 fix #1: freeze for sealed pairs only (challenger
     # present).  A sealed single has $sideName set but no challenger object,
     # so the old guard fired and silently dropped operator overrides.
     | (if $intentObj == null or $sideName == "" or (($intentObj.challenger // null) == null) then $recordEffective
        else
          ($intentObj[$sideName] // {}) as $sideObj
          | expected_of($sideObj) as $expected
          | stage_of($intentObj; $sideObj) as $stage
          | (if   $stage == "plan"   then ($expected.planner  // "")
             elif $stage == "review" then ($expected.reviewer // "")
             elif $stage == "implementation" then ($expected.coder // "")
             else "" end) as $variedModel
          | if $stage == "" or $variedModel == "" then
              # The intent could not be read.  Leave the expanded route alone
              # rather than claiming an intent application that did not happen:
              # a false challengeIntentApplied hides the loss from every later
              # check.
              $recordEffective
            else
              # HOK-3156 fix #1 (pairs): freeze every route field at its sealed
              # value.  Restoring only the varied stage let the expanded route
              # move the primary'"'"'s non-varied roles and depths after sealing
              # while the challenger kept the seal, so completed pairs differed
              # in more than one variable.  Precedence per field: sealed side →
              # the pre-expansion route → the expanded route.  The varied stage
              # is the special case where the sealed value is the experiment.
              reduce $fields[] as $f ($rawEffective;
                .[$f] = nz($expected[$f]; nz(route_field($base; $f); route_field($route; $f))))
              | .reviewRecommended = .reviewMode
              | .challengeIntentApplied = true
              | .intendedStage = $stage
              | .challengeRouteFrozen = true
              | .rawExpandedRoute = $route
              | . as $frozen
              | .frozenFields = [$fields[] | select(route_field($route; .) != "" and ($frozen[.] // "") != route_field($route; .))]
            end
        end)
     | .reviewMode = (
         if (.challengeRouteFrozen == true) then
           (.reviewMode // "")
         else
           ($route.reviewMode // $route.reviewRecommended // .reviewMode // $base.reviewMode // $base.reviewRecommended // "")
         end
       )
     | .reviewRecommended = .reviewMode
     # HOK-3156 fix #2: executed stages keep the model and depth they ran with
     # (the pre-expansion route), whatever the expanded route or seal says.
     | ($planResult[0]? // null) as $planRes
     | ($codeResult[0]? // null) as $codeRes
     | (if $planRes != null then
          .planner = nz(route_field($base; "planner"); nz($planRes.intendedModel; ($planRes.model // .planner)))
          | .planDepth = nz(route_field($base; "planDepth"); .planDepth)
        else . end)
     | (if $codeRes != null then
          .coder = nz(route_field($base; "coder"); nz($codeRes.intendedModel; ($codeRes.model // .coder)))
          | .codeDepth = nz(route_field($base; "codeDepth"); .codeDepth)
        else . end)
     | (if $executedStages != "" then .executedStagesPinned = ($executedStages | split(",")) else del(.executedStagesPinned) end)
     | .provenance = (($base.provenance // {}) + ($route.provenance // {}) + {
         source: "expanded",
         appliedFrom: $routeFile,
         appliedAt: (
           if (($base.provenance.appliedFrom // "") == $routeFile)
             and (($base.coder // "") == ($route.coder // ""))
             and (($base.codeDepth // "") == ($route.codeDepth // ""))
             and (($base.reviewer // "") == ($route.reviewer // ""))
             and (($base.reviewMode // $base.reviewRecommended // "") == ($route.reviewMode // $route.reviewRecommended // ""))
           then ($base.provenance.appliedAt // (now | todateiso8601))
           else (now | todateiso8601)
           end
         )
       })' \
    --arg routeFile "$route_file" \
    --arg side "$challenge_side" \
    --arg executedStages "$executed_stages" \
    --arg recordPlanner "$record_planner" \
    --arg recordCoder "$record_coder" \
    --arg recordReviewer "$record_reviewer" \
    --argjson fields '["planner","coder","reviewer","planDepth","codeDepth","reviewMode"]' \
    --slurpfile intent "${challenge_intent_file:-/dev/null}" \
    --slurpfile planResult "${planning_result_file:-/dev/null}" \
    --slurpfile codeResult "${coding_result_file:-/dev/null}" \
    --slurpfile route "$route_file"; then
    log "warn" "expanded route invalid: $route_file (failed to update .routing-complete)"
    active_route="$(route_lifecycle_route_id "$feature_dir/.routing-complete" 2>/dev/null || true)"
    log_route_lifecycle "expansion_failed" "issue=$issue" "reason=invalid_artifact" "active_route=\"${active_route}\""
    return 1
  fi
  # The intent is written once at selection and is read-only from here on.
  # Copying the consumed intent back over the feature-dir file (and, previously,
  # over .tasks[].challengeIntent) let a rerouting pass overwrite the selection
  # record with whichever schema it happened to load — one-way corruption that
  # disarmed preservation for every later phase of the same task.
  if [[ -n "$challenge_intent_file" && ! -f "$feature_dir/challenge-intent.json" ]]; then
    cp "$challenge_intent_file" "$feature_dir/challenge-intent.json" 2>/dev/null || true
  fi

  local frozen_fields
  frozen_fields="$(jq -r '(.frozenFields // []) | join(",")' "$routing_file" 2>/dev/null || true)"
  if [[ -n "$frozen_fields" ]]; then
    log_route_lifecycle "challenge_route_frozen" "issue=$issue" "side=$challenge_side" "fields=$frozen_fields"
  fi

  if ! sync_challenger_shared_route_from_primary "$routing_file" "$issue" "$state_file" "$challenge_intent_file" "$challenge_side"; then
    active_route="$(route_lifecycle_route_id "$routing_file" 2>/dev/null || true)"
    log_route_lifecycle "expansion_failed" "issue=$issue" "reason=challenger_shared_route_diverged" "active_route=\"${active_route}\""
    return 1
  fi
  if [[ -n "$challenge_intent_tmp" ]]; then
    rm -f "$challenge_intent_tmp" 2>/dev/null || true
    challenge_intent_tmp=""
  fi

  planner_model="$(jq -r '.planner // empty' "$routing_file" 2>/dev/null || true)"
  plan_depth="$(jq -r '.planDepth // empty' "$routing_file" 2>/dev/null || true)"
  coder_model="$(jq -r '.coder // empty' "$routing_file" 2>/dev/null || true)"
  code_depth="$(jq -r '.codeDepth // empty' "$routing_file" 2>/dev/null || true)"
  reviewer_model="$(jq -r '.reviewer // empty' "$routing_file" 2>/dev/null || true)"
  review_mode="$(jq -r '(.reviewMode // .reviewRecommended // empty)' "$routing_file" 2>/dev/null || true)"

  # HOK-3811/6c: when a sealed pair-freeze wrote a model that differs from the
  # operator's recorded choice, append a 'challenge' override to the route
  # record so the drop is visible in the override history.  This is a separate
  # call per replaced role so writePersistedContract appends exactly one
  # override entry (not one per every stage in a bulk write).
  # parseRouteOverride requires pairId and side for challenge-source entries;
  # without them the entry is silently dropped on the next read.
  if [[ -n "$challenge_side" && -n "$challenge_intent_file" ]]; then
    local freeze_pair_id
    freeze_pair_id="$(jq -r '.pairId // .primary.pairId // ""' "$challenge_intent_file" 2>/dev/null || true)"
    if [[ -n "$freeze_pair_id" ]]; then
      local -a pair_freeze_args=(--keep-selected-at --override-source challenge \
        --reason sealed-pair-freeze --pair-id "$freeze_pair_id" --side "$challenge_side")
      # Record the pair-freeze drop loudly: if the override-append write fails,
      # surface it to stderr so the drop is not silent.  Do not suppress the
      # exit status; the apply continues because phase-config will be rewritten
      # by the main write below either way, but an override-append failure
      # warrants at least a log line.
      if [[ -n "$record_coder"    && -n "$coder_model"    && "$coder_model"    != "$record_coder" ]]; then
        phase_config_write_stages "$feature_dir" "${pair_freeze_args[@]}" --coder "$coder_model" >/dev/null \
          || log "warn" "pair-freeze challenge override-append failed (coder=$coder_model pair=$freeze_pair_id)"
      fi
      if [[ -n "$record_planner"  && -n "$planner_model"  && "$planner_model"  != "$record_planner" ]]; then
        phase_config_write_stages "$feature_dir" "${pair_freeze_args[@]}" --planner "$planner_model" >/dev/null \
          || log "warn" "pair-freeze challenge override-append failed (planner=$planner_model pair=$freeze_pair_id)"
      fi
      if [[ -n "$record_reviewer" && -n "$reviewer_model" && "$reviewer_model" != "$record_reviewer" ]]; then
        phase_config_write_stages "$feature_dir" "${pair_freeze_args[@]}" --reviewer "$reviewer_model" >/dev/null \
          || log "warn" "pair-freeze challenge override-append failed (reviewer=$reviewer_model pair=$freeze_pair_id)"
      fi
    fi
  fi

  ensure_phase_config_state_file "$feature_dir"

  # HOK-3511: one writer call. writePersistedContract derives each stage's
  # agent and provider from its model (effective registry); executed stages
  # are skipped so their phase-config entry stays exactly as launched
  # (HOK-3156 fix #2). --keep-selected-at preserves each block's selectedAt.
  local -a write_args=(--keep-selected-at)
  [[ -n "$executed_stages" ]] && write_args+=(--skip-stages "$executed_stages")
  [[ -n "$planner_model" ]] && write_args+=(--planner "$planner_model" --plan-depth "$plan_depth")
  [[ -n "$coder_model" ]] && write_args+=(--coder "$coder_model" --code-depth "$code_depth")
  [[ -n "$reviewer_model" ]] && write_args+=(--reviewer "$reviewer_model" --review-mode "$review_mode")
  if ! phase_config_write_stages "$feature_dir" "${write_args[@]}" >/dev/null; then
    log "warn" "expanded route invalid: $route_file (failed to update .phase-config.json)"
    active_route="$(route_lifecycle_route_id "$routing_file" 2>/dev/null || true)"
    log_route_lifecycle "expansion_failed" "issue=$issue" "reason=invalid_artifact" "active_route=\"${active_route}\""
    return 1
  fi

  if [[ -n "$state_file" && -f "$state_file" ]]; then
    if ! state_mutate "$state_file" \
      '.tasks[$issue].plannerModel = $plannerModel
       | .tasks[$issue].coderModel = $coderModel
       | .tasks[$issue].reviewerModel = $reviewerModel
       | .tasks[$issue].planDepth = $planDepth
       | .tasks[$issue].codeDepth = $codeDepth
       | .tasks[$issue].reviewMode = $reviewMode
       # challengeIntent is deliberately NOT written here.  It records the arm
       # chosen at selection time; rerouting consumes it and must never author it.
       | .tasks[$issue].slug = (.tasks[$issue].slug // $slug)
       | .tasks[$issue].worktree = (.tasks[$issue].worktree // $worktree)
       | .tasks[$issue].updated = (now | todate)' \
      --arg issue "$issue" \
      --arg slug "$slug" \
      --arg worktree "$worktree_dir" \
      --arg plannerModel "$planner_model" \
      --arg coderModel "$coder_model" \
      --arg reviewerModel "$reviewer_model" \
      --arg planDepth "$plan_depth" \
      --arg codeDepth "$code_depth" \
      --arg reviewMode "$review_mode"; then
      log "warn" "expanded route invalid: $route_file (failed to update workflow state)"
      active_route="$(route_lifecycle_route_id "$routing_file" 2>/dev/null || true)"
      log_route_lifecycle "expansion_failed" "issue=$issue" "reason=invalid_artifact" "active_route=\"${active_route}\""
      return 1
    fi
  fi

  bootstrap_route="$(route_lifecycle_route_id "$feature_dir/.initial-route.json" 2>/dev/null || true)"
  expanded_route="$(route_lifecycle_route_id "$route_file" 2>/dev/null || true)"
  active_route="$(route_lifecycle_route_id "$routing_file" 2>/dev/null || true)"
  if [[ -n "$bootstrap_route" && -n "$active_route" && "$bootstrap_route" != "$active_route" ]]; then
    route_changed="true"
  fi
  if [[ -n "$bootstrap_route" && "$bootstrap_route" == "$active_route" ]]; then
    source="preserved"
  fi

  local is_cache_hit
  is_cache_hit="$(jq -r '.cache_hit // false' "$route_file" 2>/dev/null || echo "false")"

  if [[ "$is_cache_hit" == "true" ]]; then
    local packet_hash
    packet_hash="$(jq -r '.packet_hash // ""' "$route_file" 2>/dev/null || true)"
    log_route_lifecycle "expansion_cache_hit" \
      "issue=$issue" \
      "route=\"${expanded_route}\"" \
      "packet_hash=${packet_hash:0:12}"
  else
    log_route_lifecycle "expanded_assigned" \
      "issue=$issue" \
      "bootstrap_route=\"${bootstrap_route}\"" \
      "expanded_route=\"${expanded_route}\"" \
      "route_changed=$route_changed" \
      "source=$source"
  fi

  log_router_route_summary "$issue" "$routing_file"

  # HOK-3156 fail-closed fallback: the freeze cannot guarantee a one-variable
  # pair when the sealed side is incomplete (e.g. an envelope intent without
  # depths whose pre-expansion routes already differed). Report the drift with
  # a distinct rc so the caller collapses the pair instead of letting one arm
  # drift; the route written above stays valid for a solo run.
  APPLY_EXPANDED_ROUTE_DRIFT_DETAIL=""
  local pair_collapsed="false"
  if [[ -n "$state_file" && -f "$state_file" ]] \
    && jq -e --arg i "$issue" '.tasks[$i].challenge == false' "$state_file" >/dev/null 2>&1; then
    pair_collapsed="true"
  fi
  if [[ -n "$challenge_side" && "$pair_collapsed" != "true" && -f "$feature_dir/challenge-intent.json" ]]; then
    local drifted="" drift_rc=0
    drifted="$(challenge_route_drift_check "$routing_file" "$issue" "$challenge_side" \
      "$feature_dir/challenge-intent.json" "$state_file")" || drift_rc=$?
    if [[ "$drift_rc" -eq 3 ]]; then
      APPLY_EXPANDED_ROUTE_DRIFT_DETAIL="dimensions=${drifted:-unknown}"
      log "warn" "challenge route drift after expanded route for $issue ($APPLY_EXPANDED_ROUTE_DRIFT_DETAIL)"
      log_route_lifecycle "challenge_route_drift" "issue=$issue" "side=$challenge_side" "$APPLY_EXPANDED_ROUTE_DRIFT_DETAIL"
      return 3
    fi
  fi

  return 0
}

# Gate: check expansion handshake before plan→code transition.
# Args: <feature_dir> <issue> <repo_dir>
# Returns 0 (pass or warn) or 1 (block).
mill_check_expansion_handshake() {
  local feature_dir="$1" issue="$2" repo_dir="$3"
  local reason policy

  reason="$(mill_expansion_handshake_reason "$feature_dir")"
  case "$reason" in
    already-expanded|expanded-route-present)
      if router_log_verbose_enabled; then
        log "info" "[expansion-handshake] PASS issue=$issue reason=$reason"
      fi
      return 0
      ;;
  esac

  policy="$(get_expansion_handshake_policy "$repo_dir")"

  if [[ "$policy" == "warn" ]]; then
    log "warn" "[expansion-handshake] WARN issue=$issue reason=$reason policy=warn"
    return 0
  fi

  log "warn" "[expansion-handshake] BLOCKED issue=$issue reason=$reason policy=$policy recover=\"wavemill expand $issue\""
  return 1
}

expansion_recovery_state_file() {
  local feature_dir="$1"
  printf '%s/.expansion-recovery-state.json\n' "$feature_dir"
}

ensure_expansion_recovery_state_file() {
  local feature_dir="$1"
  local state_file
  state_file="$(expansion_recovery_state_file "$feature_dir")"

  if [[ -f "$state_file" ]]; then
    return 0
  fi

  printf '{}\n' | write_json_artifact "$state_file"
}

expansion_recovery_already_attempted() {
  local feature_dir="$1"
  local state_file
  state_file="$(expansion_recovery_state_file "$feature_dir")"

  [[ -f "$state_file" ]] || return 1
  jq -e '.attempted == true' "$state_file" >/dev/null 2>&1
}

expansion_recovery_mark_attempted() {
  local feature_dir="$1" issue="$2" reason="$3"
  local state_file
  state_file="$(expansion_recovery_state_file "$feature_dir")"

  ensure_expansion_recovery_state_file "$feature_dir" || return 1
  state_mutate "$state_file" \
    '.attempted = true
     | .issue = $issue
     | .reason = $reason
     | .status = (.status // "pending")
     | .attemptedAt = (.attemptedAt // (now | todateiso8601))
     | .completedAt = (.completedAt // null)
     | .exitCode = (.exitCode // null)
     | .detail = (.detail // "")' \
    --arg issue "$issue" \
    --arg reason "$reason"
}

expansion_recovery_mark_result() {
  local feature_dir="$1" issue="$2" status="$3" detail="${4:-}" exit_code="${5:-}"
  local state_file
  state_file="$(expansion_recovery_state_file "$feature_dir")"

  ensure_expansion_recovery_state_file "$feature_dir" || return 1
  state_mutate "$state_file" \
    '.attempted = true
     | .issue = $issue
     | .status = $status
     | .detail = $detail
     | .completedAt = (now | todateiso8601)
     | .exitCode = (if $exitCode == "" then null else ($exitCode | tonumber) end)' \
    --arg issue "$issue" \
    --arg status "$status" \
    --arg detail "$detail" \
    --arg exitCode "$exit_code"
}

# Detail recorded by the last expansion recovery ("" when none).
expansion_recovery_detail() {
  local state_file
  state_file="$(expansion_recovery_state_file "$1")"
  [[ -f "$state_file" ]] || { echo ""; return 0; }
  jq -r '.detail // ""' "$state_file" 2>/dev/null || echo ""
}

# Re-arm recovery for another attempt (HOK-3253). The tracked
# prepare-task-inputs job counts attempts in its bounded-retry bucket, so the
# one-shot `attempted` latch would only turn a transient failure into a
# permanent skip.
expansion_recovery_rearm() {
  local feature_dir="$1" state_file
  state_file="$(expansion_recovery_state_file "$feature_dir")"
  [[ -f "$state_file" ]] || return 0
  state_mutate "$state_file" '.attempted = false | .status = "pending"'
}

wavemill_command_file_path() {
  local session="$1"
  printf '/tmp/wavemill-%s-commands\n' "$session"
}

# The bash that runs mill panes: Homebrew's bash 5 on a Mac (macOS ships 3.2),
# else the bash on PATH (Linux).
wavemill_control_pane_bash() {
  local shell_bin="/opt/homebrew/bin/bash"
  [[ -x "$shell_bin" ]] || shell_bin="bash"
  printf '%s\n' "$shell_bin"
}

# Output the merged wavemill config JSON for a repo dir, applying
# .wavemill-config.local.json (gitignored) on top of .wavemill-config.json.
# Mirrors loadWavemillConfig() in shared/lib/config.ts: objects are recursively
# merged via jq's `*`, arrays are replaced. Use this in shell sites that need to
# see per-developer overrides — currently the integration-window spawn gate.
# Most shell reads of the base file remain direct; migrate when an overlay
# need surfaces for them.
wavemill_load_config() {
  local repo_dir="$1"
  local base="$repo_dir/.wavemill-config.json"
  local lcl="$repo_dir/.wavemill-config.local.json"
  if [[ -f "$base" && -f "$lcl" ]]; then
    jq -s '.[0] * .[1]' "$base" "$lcl" 2>/dev/null || cat "$base" 2>/dev/null || echo '{}'
  elif [[ -f "$base" ]]; then
    cat "$base"
  elif [[ -f "$lcl" ]]; then
    cat "$lcl"
  else
    echo '{}'
  fi
}

wavemill_observer_interval_seconds() {
  local merged="${1:-}" value
  [[ -n "$merged" ]] || merged="$(wavemill_load_config "${REPO_DIR:-$PWD}")"
  value="$(printf '%s' "$merged" | jq -r '.observer.intervalSeconds // 120' 2>/dev/null || echo 120)"
  [[ "$value" =~ ^[0-9]+$ && "$value" -gt 0 ]] || value=120
  printf '%s\n' "$value"
}

wavemill_observer_heartbeat_stale_seconds() {
  local merged="${1:-}" value
  [[ -n "$merged" ]] || merged="$(wavemill_load_config "${REPO_DIR:-$PWD}")"
  value="$(printf '%s' "$merged" | jq -r '.observer.heartbeatStaleSeconds // 300' 2>/dev/null || echo 300)"
  [[ "$value" =~ ^[0-9]+$ && "$value" -gt 0 ]] || value=300
  printf '%s\n' "$value"
}

wavemill_observer_max_log_lines() {
  local merged="${1:-}" value
  [[ -n "$merged" ]] || merged="$(wavemill_load_config "${REPO_DIR:-$PWD}")"
  value="$(printf '%s' "$merged" | jq -r '.observer.maxLogLines // 240' 2>/dev/null || echo 240)"
  [[ "$value" =~ ^[0-9]+$ && "$value" -gt 0 ]] || value=240
  printf '%s\n' "$value"
}

# ─── Session capabilities (HOK-3102) ─────────────────────────────────────────
#
# Shell wrappers around `resolveSessionCapabilities` (shared/lib/config.ts,
# via `tools/session-capabilities.ts`). Every producer of consumer-bound work
# must check the matching consumer through these helpers before producing work;
# private jq re-derivations from `integration.enabled` etc. are forbidden.
#
# Caching. Results are cached in a small shell-global map keyed by the tuple
#   (repo_dir, mtime .wavemill-config.json, mtime .wavemill-config.local.json,
#    MERGE_QUEUE_ENABLED, WAVEMILL_SESSION_CAPABILITIES_JSON).
# Any change to the tuple invalidates the entry, so a config edit mid-run is
# picked up on the next call while the monitor spawns tsx only once per
# config change per tick (REQ-N1).
#
# Failure handling. If the tsx spawn fails and a cached value exists, we use
# it; otherwise `wavemill_session_capabilities_json` prints nothing and
# returns rc=2. Predicate `wavemill_session_has` maps unknown → 1 (false)
# — skipping one tick of queue work is harmless. Producers of irreversible
# work (the ready-pass handoff) MUST treat unknown as transient and retry.

# Global shell map: key -> JSON. Bash 3 arrays via two parallel arrays.
if ! declare -p _WAVEMILL_SESSION_CAP_KEYS >/dev/null 2>&1; then
  # shellcheck disable=SC2034
  _WAVEMILL_SESSION_CAP_KEYS=()
  # shellcheck disable=SC2034
  _WAVEMILL_SESSION_CAP_VALUES=()
fi
_WAVEMILL_SESSION_CAP_WARNED=""

_wavemill_session_cache_lookup() {
  local key="$1"
  local i
  for ((i = 0; i < ${#_WAVEMILL_SESSION_CAP_KEYS[@]}; i++)); do
    if [[ "${_WAVEMILL_SESSION_CAP_KEYS[$i]}" == "$key" ]]; then
      printf '%s' "${_WAVEMILL_SESSION_CAP_VALUES[$i]}"
      return 0
    fi
  done
  return 1
}

_wavemill_session_cache_store() {
  local key="$1" value="$2"
  local i
  for ((i = 0; i < ${#_WAVEMILL_SESSION_CAP_KEYS[@]}; i++)); do
    if [[ "${_WAVEMILL_SESSION_CAP_KEYS[$i]}" == "$key" ]]; then
      _WAVEMILL_SESSION_CAP_VALUES[$i]="$value"
      return 0
    fi
  done
  _WAVEMILL_SESSION_CAP_KEYS+=("$key")
  _WAVEMILL_SESSION_CAP_VALUES+=("$value")
}

# Returns the session capability JSON to stdout. Prints nothing and returns 2
# on unrecoverable failure with no cache.
wavemill_session_capabilities_json() {
  local repo_dir="${1:-${REPO_DIR:-$PWD}}"

  # Explicit override (tests, emergency operator override).
  if [[ -n "${WAVEMILL_SESSION_CAPABILITIES_JSON:-}" ]]; then
    printf '%s' "$WAVEMILL_SESSION_CAPABILITIES_JSON"
    return 0
  fi

  local base_mtime lcl_mtime env_key key cached
  base_mtime="$(wavemill_file_mtime "$repo_dir/.wavemill-config.json")"
  lcl_mtime="$(wavemill_file_mtime "$repo_dir/.wavemill-config.local.json")"
  env_key="${MERGE_QUEUE_ENABLED:-}"
  key="${repo_dir}|${base_mtime}|${lcl_mtime}|${env_key}"

  if cached="$(_wavemill_session_cache_lookup "$key")"; then
    printf '%s' "$cached"
    return 0
  fi

  local tools_dir="${TOOLS_DIR:-${repo_dir%/}/tools}"
  local tool="$tools_dir/session-capabilities.ts"
  if [[ ! -f "$tool" ]]; then
    # Fall back to whichever cached value we already have for any key on this repo.
    local i
    for ((i = 0; i < ${#_WAVEMILL_SESSION_CAP_KEYS[@]}; i++)); do
      if [[ "${_WAVEMILL_SESSION_CAP_KEYS[$i]}" == "$repo_dir"* ]]; then
        printf '%s' "${_WAVEMILL_SESSION_CAP_VALUES[$i]}"
        return 0
      fi
    done
    if [[ "$_WAVEMILL_SESSION_CAP_WARNED" != "$repo_dir" ]]; then
      printf 'wavemill_session_capabilities_json: %s missing\n' "$tool" >&2
      _WAVEMILL_SESSION_CAP_WARNED="$repo_dir"
    fi
    return 2
  fi

  local output rc
  output="$(wavemill_run_tool "$tool" --repo-dir "$repo_dir" 2>/dev/null)"
  rc=$?
  if [[ $rc -ne 0 || -z "$output" ]]; then
    local i
    for ((i = 0; i < ${#_WAVEMILL_SESSION_CAP_KEYS[@]}; i++)); do
      if [[ "${_WAVEMILL_SESSION_CAP_KEYS[$i]}" == "$repo_dir"* ]]; then
        printf '%s' "${_WAVEMILL_SESSION_CAP_VALUES[$i]}"
        return 0
      fi
    done
    if [[ "$_WAVEMILL_SESSION_CAP_WARNED" != "$repo_dir" ]]; then
      printf 'wavemill_session_capabilities_json: resolver spawn failed for %s (rc=%d)\n' "$repo_dir" "$rc" >&2
      _WAVEMILL_SESSION_CAP_WARNED="$repo_dir"
    fi
    return 2
  fi

  _wavemill_session_cache_store "$key" "$output"
  printf '%s' "$output"
  return 0
}

# Predicate: exit 0 (true) if the named capability is on, 1 (false) otherwise.
# Unknown resolver state ⇒ 1 (false), so hot-path gates fail closed (D3).
# Accepts: tend | observer | mergeQueue
wavemill_session_has() {
  local capability="$1"
  local json rc
  json="$(wavemill_session_capabilities_json "${2:-${REPO_DIR:-$PWD}}")"
  rc=$?
  [[ $rc -eq 0 && -n "$json" ]] || return 1
  local value
  value="$(printf '%s' "$json" | jq -r --arg k "$capability" '.[$k] // false' 2>/dev/null || echo false)"
  [[ "$value" == "true" ]]
}

# Print the merge executor: tend | operator | none | unknown
wavemill_session_merge_executor() {
  local json rc
  json="$(wavemill_session_capabilities_json "${1:-${REPO_DIR:-$PWD}}")"
  rc=$?
  if [[ $rc -ne 0 || -z "$json" ]]; then
    printf 'unknown\n'
    return 0
  fi
  local value
  value="$(printf '%s' "$json" | jq -r '.mergeExecutor // "unknown"' 2>/dev/null || echo unknown)"
  case "$value" in
    tend|operator|none) printf '%s\n' "$value" ;;
    *) printf 'unknown\n' ;;
  esac
}

# Testing hook: clear the shell-side cache.
wavemill_session_cache_reset() {
  # shellcheck disable=SC2034
  _WAVEMILL_SESSION_CAP_KEYS=()
  # shellcheck disable=SC2034
  _WAVEMILL_SESSION_CAP_VALUES=()
  _WAVEMILL_SESSION_CAP_WARNED=""
}

# HOK-3204: prime the shell-side session-capability cache from the parent
# monitor process so subshell `$(wavemill_session_has ...)` captures inherit
# the populated arrays on fork and skip the ~1s session-capabilities.ts spawn.
# Idempotent and cheap (hits the HOK-3102 mtime-keyed cache once a pass).
monitor_prime_session_capabilities() {
  wavemill_session_capabilities_json "${1:-${REPO_DIR:-$PWD}}" >/dev/null 2>&1 || true
}

# HOK-3102 (D7): with the observer off, remove the stale findings backlog that
# nothing will ever read. Idempotent; safe to call from startup.
_cleanup_stale_observer_findings() {
  local repo_dir="${1:-${REPO_DIR:-$PWD}}"
  local findings_file="$repo_dir/.wavemill/observer-findings.jsonl"
  [[ -f "$findings_file" ]] || return 0
  if wavemill_session_has observer "$repo_dir"; then
    return 0
  fi
  local warn_marker="$repo_dir/.wavemill/.observer-findings-cleanup-warned"
  rm -f "$findings_file" 2>/dev/null || true
  if [[ ! -f "$warn_marker" ]]; then
    if declare -F startup_log >/dev/null 2>&1; then
      startup_log "Observer disabled: removed stale .wavemill/observer-findings.jsonl (nothing would ever read it)"
    fi
    : > "$warn_marker" 2>/dev/null || true
  fi
}

# Report whether a Linear credential is available WITHOUT ever printing its
# value. Returns 0 (ready) when LINEAR_API_KEY is a non-empty environment
# variable, or when a non-empty LINEAR_API_KEY assignment exists in the repo's
# .env file. Emits nothing but the exit status.
wavemill_observer_linear_credential_ready() {
  local repo_dir="${1:-${REPO_DIR:-$PWD}}"
  [[ -n "${LINEAR_API_KEY:-}" ]] && return 0
  local env_file="$repo_dir/.env"
  if [[ -f "$env_file" ]] && grep -Eq '^[[:space:]]*(export[[:space:]]+)?LINEAR_API_KEY[[:space:]]*=[[:space:]]*.+' "$env_file"; then
    return 0
  fi
  return 1
}

# Ensure LINEAR_API_KEY is exported into the current environment (so a spawned
# Observer pane inherits it) without echoing, logging, or persisting the value.
# No-op when already set or when the repo has no .env credential.
wavemill_observer_ensure_linear_key() {
  local repo_dir="${1:-${REPO_DIR:-$PWD}}"
  [[ -z "${LINEAR_API_KEY:-}" ]] || return 0
  local env_file="$repo_dir/.env" line value
  [[ -f "$env_file" ]] || return 0
  line="$(grep -E '^[[:space:]]*(export[[:space:]]+)?LINEAR_API_KEY[[:space:]]*=' "$env_file" 2>/dev/null | tail -n 1 || true)"
  [[ -n "$line" ]] || return 0
  value="${line#*=}"
  # Strip surrounding whitespace and matching quotes.
  value="${value#"${value%%[![:space:]]*}"}"
  value="${value%"${value##*[![:space:]]}"}"
  value="${value%\"}"; value="${value#\"}"
  value="${value%\'}"; value="${value#\'}"
  [[ -n "$value" ]] || return 0
  export LINEAR_API_KEY="$value"
}

# Resolve the managed Observer service mode (off|shadow|live), failing closed.
# Mirrors resolveObserverLinearServiceMode() in shared/lib/config.ts: offline and
# unknown modes resolve to off, a missing credential downgrades to off, and live
# requires full routing plus attested rollout gates or it downgrades to shadow.
wavemill_observer_linear_service_mode() {
  local merged="${1:-}" repo_dir="${2:-${REPO_DIR:-$PWD}}"
  [[ -n "$merged" ]] || merged="$(wavemill_load_config "$repo_dir")"

  local linear mode enabled detection_only
  linear="$(printf '%s' "$merged" | jq -c '.observer.linear // {}' 2>/dev/null || echo '{}')"
  mode="$(printf '%s' "$linear" | jq -r '.mode // empty' 2>/dev/null || true)"
  enabled="$(printf '%s' "$linear" | jq -r '.enabled // false' 2>/dev/null || echo false)"
  detection_only="$(printf '%s' "$linear" | jq -r '.detectionOnly // false' 2>/dev/null || echo false)"

  # Derive the requested mode from legacy fields when no explicit mode is set.
  if [[ -z "$mode" ]]; then
    if [[ "$enabled" != "true" ]]; then
      mode="off"
    elif [[ "$detection_only" == "true" ]]; then
      mode="offline"
    else
      mode="live"
    fi
  fi

  case "$mode" in
    off|offline) printf 'off\n'; return 0 ;;
    shadow|live) ;;
    *) printf 'off\n'; return 0 ;;
  esac

  # Both shadow and live read Linear; without a credential, fail closed to off.
  if ! wavemill_observer_linear_credential_ready "$repo_dir"; then
    printf 'off\n'
    return 0
  fi

  if [[ "$mode" == "shadow" ]]; then
    printf 'shadow\n'
    return 0
  fi

  # live: require full routing and every attested rollout gate.
  local team project label gates trial rollback max_proposed
  team="$(printf '%s' "$linear" | jq -r '.team // empty' 2>/dev/null || true)"
  project="$(printf '%s' "$linear" | jq -r '.project // empty' 2>/dev/null || true)"
  label="$(printf '%s' "$linear" | jq -r '.label // empty' 2>/dev/null || true)"
  gates="$(printf '%s' "$linear" | jq -r '.rollout.gatesPassed // false' 2>/dev/null || echo false)"
  trial="$(printf '%s' "$linear" | jq -r '.rollout.shadowTrialCompleted // false' 2>/dev/null || echo false)"
  rollback="$(printf '%s' "$linear" | jq -r '.rollout.rollbackRehearsed // false' 2>/dev/null || echo false)"
  max_proposed="$(printf '%s' "$linear" | jq -r '.rollout.maxProposedPerPass // 5' 2>/dev/null || echo 5)"

  if [[ -n "$team" && -n "$project" && -n "$label" \
        && "$gates" == "true" && "$trial" == "true" && "$rollback" == "true" \
        && "$max_proposed" =~ ^[0-9]+$ && "$max_proposed" -gt 0 ]]; then
    printf 'live\n'
  else
    printf 'shadow\n'
  fi
}

wavemill_command_offset_path() {
  local session="$1"
  printf '/tmp/wavemill-%s-commands.offset\n' "$session"
}

wavemill_build_control_pane_command() {
  local mode="$1" session="$2" monitor_script="$3" monitor_env="$4" lib_dir="$5"
  local input_reader_script cmd_file offset_file shell_bin setup_cmd command_string

  input_reader_script="$lib_dir/wavemill-input-reader.sh"
  cmd_file="$(wavemill_command_file_path "$session")"
  offset_file="$(wavemill_command_offset_path "$session")"
  shell_bin="$(wavemill_control_pane_bash)"

  case "$mode" in
    startup)
      setup_cmd=": > $(printf '%q' "$cmd_file"); printf '0\\n' > $(printf '%q' "$offset_file"); "
      ;;
    recovery)
      setup_cmd=""
      ;;
    *)
      return 1
      ;;
  esac

  printf -v command_string '%q -lc %q' "$shell_bin" \
    "clear; ${setup_cmd}$(printf '%q %q %q %q' "$lib_dir/wavemill-monitor-supervisor.sh" "$session" "$monitor_script" "$monitor_env") </dev/null & supervisor_pid=\$!; trap 'kill \"\$supervisor_pid\" >/dev/null 2>&1 || true' EXIT INT TERM; exec env WAVEMILL_SESSION=$(printf '%q' "$session") $(printf '%q %q' "$input_reader_script" "$session")"
  printf '%s\n' "$command_string"
}

# ============================================================================
# TASK PACKET DETECTION
# ============================================================================

# Check if issue description is already a detailed task packet
# Recognizes both old (9-section) and new (header) formats
is_task_packet() {
  local description="$1"
  # Check for common task packet markers (h2 or h3 level)
  # Now also recognizes the new "Quick Reference" header format
  echo "$description" | grep -qE "(##+ (1\\.|Objective)|##+ What|##+ Technical Context|##+ Success Criteria|## Task Packet|Quick Reference|## Detailed Sections)"
}

# ============================================================================
# PRIORITY SCORING ALGORITHM
# ============================================================================

# Calculate priority score for a list of issues (JSON input)
# Returns: identifier|slug|title|area|score
score_and_rank_issues() {
  local backlog_json="$1"
  local show_limit="${2:-9}"
  local focus_milestones_json="${3:-[]}"

  printf '%s\n' "$backlog_json" | jq -r \
    --argjson show_limit "$show_limit" '
    # Filter to backlog/todo only (BacklogRecord has .state as a string)
    map(select((.state|ascii_downcase) == "todo" or (.state|ascii_downcase) == "backlog"))

    # Enrich each task with output fields
    | map(. + {
        # Extract area for conflict detection (BacklogRecord has .labels as a flat string array)
        area: (
          (.labels // [])
          | map(select(test("^(Area|Component|Page|Route):")))
          | .[0] // ""
        ),

        # Check if task has detailed description (task packet); used by expand.sh to filter
        has_detailed_plan: (
          .description // ""
          | test("##+ (1\\.|Objective|What|Technical Context|Success Criteria|Implementation)")
        ),

        # Count how many incomplete issues block this; callers split UNBLOCKED/BLOCKED on this
        blocked_by_count: ((.dependsOn // []) | length)
      })

    # Score: priority descending, estimate ascending (missing = 2), then age ascending.
    # Priority 0 (unscored) is treated as Medium (3).
    # score = (5 - normalized_priority) * 100 - normalized_estimate
    | map(. + {
        score: (
          ((if (.priority // 0) == 0 then 3 else .priority end) as $p
          | (5 - $p) * 100)
          - (.estimate // 2)
        )
      })

    # Sort: score descending (higher = more urgent), then id ascending (older issue first)
    | sort_by(-.score, .id)

    # Take top candidates for display
    | .[0:$show_limit]
    | .[]
    | "\(.id)|\(.title|ascii_downcase|gsub("[^a-z0-9]+";"-"))|\(.title)|\(.area)|\(.score)|\(.has_detailed_plan)|\(.blocked_by_count)"
  '
}

# Fields mill startup reads from issue.json. Keep this aligned with the
# startup consumers before broadening backlog-payload reuse.
# Note: labels.nodes is also required (checked separately in jq filter below)
_WAVEMILL_REQUIRED_ISSUE_FIELDS=(identifier title description)

# issue_payload_is_complete <json>
# Exit 0 when startup can safely reuse the backlog payload as issue.json.
# Accepts JSON as $1 or on stdin.
issue_payload_is_complete() {
  local json="${1:-}"
  if [[ -z "$json" ]]; then
    json=$(cat)
  fi

  local field_filter field
  field_filter='['
  for field in "${_WAVEMILL_REQUIRED_ISSUE_FIELDS[@]}"; do
    field_filter+="\"$field\","
  done
  field_filter="${field_filter%,}]"

  local ok
  ok=$(printf '%s' "$json" | jq -e --argjson required_fields "$field_filter" '
    . as $record |
    ($required_fields | all(. as $field | (($record[$field] // "") != "")))
    and ((.labels.nodes | type) == "array")
  ' 2>/dev/null) || return 1

  [[ "$ok" == "true" ]]
}

# ============================================================================
# ISSUE EXPANSION
# ============================================================================

# Expand issue with expand-issue.ts if available
# Args: issue_id, output_file, [--no-update to skip Linear update]
# Note: Linear is always updated by default. Pass --no-update to opt out.
expand_issue_with_tool() {
  local issue_id="$1"
  local out_file="$2"
  local no_update_flag="${3:-}"
  local tools_dir="${TOOLS_DIR:?TOOLS_DIR must be set}"

  if [[ ! -f "$tools_dir/expand-issue.ts" ]]; then
    return 1
  fi

  # Build command — Linear update is the default, --no-update opts out
  local cmd_args=("$tools_dir/expand-issue.ts" "$issue_id" "--output" "$out_file")
  if [[ "$no_update_flag" == "--no-update" ]]; then
    cmd_args+=("--no-update")
  fi

  # Run with real-time output using process substitution
  local log_file="/tmp/expand-issue-${issue_id}.log"

  # Show command being run
  echo "  Running: wavemill_run_tool expand-issue.ts $issue_id --output ... ${no_update_flag}" >&2

  # Use tee to show output in real-time AND capture to log file
  if wavemill_run_tool "${cmd_args[@]}" 2>&1 | tee "$log_file"; then
    return 0
  else
    # Print error summary
    echo "" >&2
    echo "Error expanding issue $issue_id (exit code: $?)" >&2
    echo "Full log saved to: $log_file" >&2
    return 1
  fi
}

# For backwards compatibility with wavemill-mill.sh
# Fetches current description and checks if expansion is needed
# If needed, calls expand_issue_with_tool
write_task_packet() {
  local issue_id="$1"
  local out_file="$2"
  local tools_dir="${TOOLS_DIR:?TOOLS_DIR must be set}"

  # Fetch current description (strip dotenv stdout noise before parsing JSON)
  local issue_json=$(wavemill_run_tool "get-issue.ts" "$issue_id" --json 2>/dev/null | sed '/^\[dotenv/d' || echo "{}")
  local current_desc=$(echo "$issue_json" | jq -r '.description // ""')

  # Check if already a task packet
  if is_task_packet "$current_desc"; then
    # For existing task packets, write to main file
    echo "$current_desc" > "$out_file"
    return 0
  fi

  # Try to expand (Linear update is now the default)
  # This will create three files:
  #   - $out_file (full content for Linear)
  #   - ${out_file%.md}-header.md (brief header)
  #   - ${out_file%.md}-details.md (detailed sections)
  if expand_issue_with_tool "$issue_id" "$out_file"; then
    # Move header to main file for loading by mill
    local header_file="${out_file%.md}-header.md"
    if [[ -f "$header_file" ]]; then
      mv "$header_file" "$out_file"
      # Details file stays as ${out_file%.md}-details.md for on-demand access
    fi
    return 0
  else
    # Fallback: just use the raw description
    echo "$current_desc" > "$out_file"
    return 1
  fi
}

# ============================================================================
# TASK PHASE MANAGEMENT
# ============================================================================

# Update the phase field on a task in the state file.
# Args: $1 = state_file, $2 = issue_id, $3 = phase (planning|executing|pr-review|merged)
set_task_phase() {
  local state_file="$1" issue="$2" phase="$3"
  state_mutate "$state_file" \
    '.tasks[$issue].phase = $phase | .tasks[$issue].updated = (now | todate)' \
    --arg issue "$issue" --arg phase "$phase"
}

# Canonical task-phase reader (HOK-2903). Before canonicalization the parent
# mill and the extracted monitor each carried a private copy: the parent's raw
# `jq -r ... 2>/dev/null` silently returned an empty string when $STATE_FILE
# was missing, unreadable, or malformed — making downstream comparisons like
# [[ "$phase" == "planning" ]] read as "some other phase" instead of "state is
# gone" — while the monitor wrapped the read in read_state_value so every
# failure mode fell back to "executing". The monitor was the only scope with
# live callers, so its semantics are canonical:
#   - $STATE_FILE missing, zero-byte, or unreadable  -> "executing"
#   - jq parse error                                 -> "executing"
#   - task absent, or task present without a .phase  -> "executing"
#   - otherwise                                      -> .tasks[$issue].phase
# The read_state_value guard is inlined here (rather than moving that helper
# out of the monitor, which has 74 other callers) so this stays self-contained
# while remaining byte-equivalent to the monitor's pre-change behavior.
get_task_phase() {
  local issue="$1"
  local value
  if [[ ! -r "$STATE_FILE" || ! -s "$STATE_FILE" ]]; then
    printf 'executing\n'
    return 0
  fi
  if value=$(jq -r --arg issue "$issue" \
      '.tasks[$issue].phase // "executing"' "$STATE_FILE" 2>/dev/null); then
    printf '%s\n' "$value"
  else
    printf 'executing\n'
  fi
}

# ============================================================================
# Hook Configuration
# ============================================================================

# Log a hook warning once per session to avoid repeated noise for the same
# broken installation state across planning/coding/review launches.
warn_once_per_session() {
  local warning_key="$1" message="$2"
  local session="${SESSION:-}"
  local warning_file

  if [[ -z "$session" ]]; then
    log "warn" "$message"
    return 0
  fi

  warning_file="/tmp/wavemill-${session}-hook-warnings.txt"
  if [[ -f "$warning_file" ]] && grep -qxF "$warning_key" "$warning_file" 2>/dev/null; then
    return 0
  fi

  log "warn" "$message"
  printf '%s\n' "$warning_key" >> "$warning_file" 2>/dev/null || true
}

normalize_worktree_path() {
  local path="$1"
  local parent_dir base_name

  if [[ -d "$path" ]]; then
    (cd "$path" && pwd -P)
    return 0
  fi

  parent_dir="$(dirname "$path")"
  base_name="$(basename "$path")"
  if [[ -d "$parent_dir" ]]; then
    printf '%s/%s\n' "$(cd "$parent_dir" && pwd -P)" "$base_name"
    return 0
  fi

  printf '%s\n' "$path"
}

ensure_worktree() {
  local branch="$1"
  local desired_path="$2"
  local repo_dir="${3:-$PWD}"
  local worktree_list="" existing_path="" line="" current_path=""
  local hook_script agent_name
  local desired_cmp_path existing_cmp_path

  if ! worktree_list="$(git -C "$repo_dir" worktree list --porcelain 2>/dev/null)"; then
    echo "Error: failed to inspect git worktree registrations for $branch" >&2
    if [[ -n "${WAVEMILL_SESSION:-}" && -n "${WAVEMILL_ISSUE:-}" ]] && command -v jq >/dev/null 2>&1; then
      hook_script="$(cd "$(dirname "${BASH_SOURCE[0]}")/../hooks" && pwd)/wavemill-hook-protocol.sh"
      if ! declare -F wavemill_hook_write >/dev/null 2>&1 && [[ -f "$hook_script" ]]; then
        # shellcheck source=/dev/null
        source "$hook_script"
      fi
      if declare -F wavemill_hook_write >/dev/null 2>&1; then
        agent_name="${AGENT_CMD:-${CURRENT_AGENT:-wavemill}}"
        wavemill_hook_write "error" "worktree-setup" "worktree-collision" "$agent_name" "" "monitor" || true
      fi
    fi
    return 1
  fi

  while IFS= read -r line || [[ -n "$line" ]]; do
    case "$line" in
      worktree\ *)
        current_path="${line#worktree }"
        ;;
      branch\ refs/heads/*)
        if [[ "${line#branch refs/heads/}" == "$branch" ]]; then
          existing_path="$current_path"
          break
        fi
        ;;
      "")
        current_path=""
        ;;
    esac
  done <<< "$worktree_list"

  desired_cmp_path="$(normalize_worktree_path "$desired_path")"

  if [[ -z "$existing_path" ]]; then
    git -C "$repo_dir" worktree add "$desired_path" "$branch" >/dev/null || return 1
    printf '%s\n' "$desired_path"
    return 0
  fi

  existing_cmp_path="$(normalize_worktree_path "$existing_path")"

  if [[ "$existing_cmp_path" == "$desired_cmp_path" ]]; then
    if [[ -d "$existing_path" ]]; then
      printf '%s\n' "$desired_path"
      return 0
    fi
    echo "Detected stale worktree registration for $branch at $desired_path; pruning" >&2
  else
    if [[ -d "$existing_path" ]]; then
      echo "Reusing existing worktree for $branch at $existing_path" >&2
      printf '%s\n' "$existing_path"
      return 0
    fi
    echo "Detected stale worktree registration for $branch at $existing_path; recreating at $desired_path" >&2
  fi

  if ! git -C "$repo_dir" worktree prune >/dev/null; then
    echo "Error: failed to prune stale worktree registration for $branch" >&2
  elif git -C "$repo_dir" worktree add "$desired_path" "$branch" >/dev/null; then
    printf '%s\n' "$desired_path"
    return 0
  fi

  echo "Error: failed to prepare worktree for $branch" >&2
  if [[ -n "${WAVEMILL_SESSION:-}" && -n "${WAVEMILL_ISSUE:-}" ]] && command -v jq >/dev/null 2>&1; then
    hook_script="$(cd "$(dirname "${BASH_SOURCE[0]}")/../hooks" && pwd)/wavemill-hook-protocol.sh"
    if ! declare -F wavemill_hook_write >/dev/null 2>&1 && [[ -f "$hook_script" ]]; then
      # shellcheck source=/dev/null
      source "$hook_script"
    fi
    if declare -F wavemill_hook_write >/dev/null 2>&1; then
      agent_name="${AGENT_CMD:-${CURRENT_AGENT:-wavemill}}"
      wavemill_hook_write "error" "worktree-setup" "worktree-collision" "$agent_name" "" "monitor" || true
    fi
  fi
  return 1
}

wavemill_lock_run() {
  local lock_name="$1"
  shift

  local session="${SESSION:-global}"
  local lock_root="/tmp/wavemill-${session}-locks"
  mkdir -p "$lock_root"

  local lock_dir="$lock_root/${lock_name}.lock"
  local max_retries="${WAVEMILL_LOCK_MAX_RETRIES:-300}"
  local sleep_seconds="${WAVEMILL_LOCK_SLEEP_SECONDS:-0.1}"
  if ! state_lock_acquire "$lock_dir" "$max_retries" "$sleep_seconds" "wavemill_lock_run:$lock_name"; then
    if declare -F startup_log >/dev/null 2>&1; then startup_log "Warning: wavemill_lock_run timeout on $lock_name; aborting locked operation"; fi
    return 1
  fi

  "$@"
  local rc=$?
  state_lock_release "$lock_dir"
  return "$rc"
}

# Configure agent hooks for status tracking in a worktree-specific settings file.
# This writes to .claude/settings.local.json (gitignored) so hooks only affect
# wavemill-launched agents, not standalone Claude usage.
#
# Args: $1 = agent_cmd (claude|codex), $2 = worktree_dir
configure_agent_hooks() {
  local agent_cmd="$1" worktree_dir="$2"
  local tools_dir="${TOOLS_DIR:-}"
  local wavemill_root="${tools_dir%/tools}"
  local hooks_dir="$wavemill_root/shared/hooks"
  local claude_hook="$hooks_dir/claude-status-hook.sh"
  local tmp config_file

  # Gracefully skip if jq is unavailable or worktree is invalid
  command -v jq >/dev/null 2>&1 || return 0
  [[ -n "$worktree_dir" && -d "$worktree_dir" ]] || return 0

  case "$agent_cmd" in
    claude)
      # Claude hooks are part of the wavemill installation, so every repo uses
      # the same canonical adapter.
      if [[ ! -x "$claude_hook" ]]; then
        warn_once_per_session \
          "claude-hook-unavailable:$claude_hook" \
          "  Hook status unavailable (missing wavemill hook $claude_hook)"
        return 0
      fi

      # Create .claude directory if needed
      mkdir -p "$worktree_dir/.claude"
      config_file="$worktree_dir/.claude/settings.local.json"

      # Initialize or validate existing config
      if [[ ! -f "$config_file" ]]; then
        printf '{}\n' > "$config_file"
      elif ! jq empty "$config_file" >/dev/null 2>&1; then
        log "warn" "  Invalid JSON in $config_file, resetting local hook config"
        printf '{}\n' > "$config_file"
      fi

      # Merge hook configuration using jq (atomic via tmp + mv)
      # WAVEMILL_DASHBOARD_PID is available via tmux session environment
      tmp=$(mktemp) || {
        log "warn" "  Failed to allocate temp file for Claude hook config"
        return 0
      }

      if jq \
        --arg hook_cmd "$claude_hook" \
        '
        . as $base |
        ($base.hooks // {}) as $hooks |
        $base + {
          hooks: ($hooks + {
            UserPromptSubmit: (($hooks.UserPromptSubmit // []) + [{hooks: [{type: "command", command: $hook_cmd}]}] | unique_by(.hooks[0].command)),
            PreToolUse: (($hooks.PreToolUse // []) + [{hooks: [{type: "command", command: $hook_cmd}]}] | unique_by(.hooks[0].command)),
            Stop: (($hooks.Stop // []) + [{hooks: [{type: "command", command: $hook_cmd}]}] | unique_by(.hooks[0].command)),
            StopFailure: (($hooks.StopFailure // []) + [{hooks: [{type: "command", command: $hook_cmd}]}] | unique_by(.hooks[0].command)),
            Notification: (($hooks.Notification // []) + [{hooks: [{type: "command", command: $hook_cmd}]}] | unique_by(.hooks[0].command))
          })
        }
        ' "$config_file" > "$tmp" 2>/dev/null; then
        mv "$tmp" "$config_file"
        log "debug" "  Configured Claude hook status in $config_file"
      else
        rm -f "$tmp"
        log "warn" "  Failed to write Claude hook config at $config_file"
      fi
      ;;

    codex)
      # Codex autonomous launches report completion from their wrapper; while
      # running, the dashboard falls back to pane/process liveness.
      log "debug" "  Codex status tracking via launcher exit hook"
      ;;

    *)
      # Generic agents use process monitoring - no config needed
      log "debug" "  Generic agent status tracking via process monitor"
      ;;
  esac
}

# Mutate a JSON state file under a portable POSIX lock.
# Usage: state_mutate <state_path> <jq_filter> [jq_args...]
state_mutate() {
  local state_path="$1" jq_filter="$2"
  shift 2

  local lock_dir="${state_path}.lock"
  local tmp_file="${state_path}.tmp.$$.$RANDOM"
  local err_file="/tmp/wavemill-state-mutate-$$.$RANDOM.err"
  local max_retries="${STATE_MUTATE_MAX_RETRIES:-50}"
  local sleep_seconds="${STATE_MUTATE_SLEEP_SECONDS:-0.1}"

  if [[ ! -f "$state_path" ]]; then
    echo "state_mutate: state file not found: $state_path" >&2
    return 1
  fi

  if ! state_lock_acquire "$lock_dir" "$max_retries" "$sleep_seconds" "state_mutate"; then
    echo "state_mutate: lock timeout on $state_path after $max_retries retries" >&2
    return 1
  fi

  local mutate_status=0
  # HOK-3190: compact output. The 15 MB pretty-printed state file re-parses in
  # ~0.8 s; compact JSON gives ~40 % size + proportional parse-time back on
  # every state_mutate.
  if jq -c "$@" "$jq_filter" "$state_path" > "$tmp_file" 2>"$err_file"; then
    # HOK-3222 / HOK-3373: with the lock held and before the rename, gate
    # control writes against settled / non-current runs (the tool reverts
    # them in $tmp_file, status 3) and shadow-validate the task records this
    # write adds or changes (status 2). The write proceeds with whatever the
    # tool left in $tmp_file.
    _wavemill_validate_task_record_write "$state_path" "$tmp_file" || true
    mv "$tmp_file" "$state_path" || mutate_status=$?
  else
    mutate_status=$?
    cat "$err_file" >&2
  fi

  rm -f "$tmp_file" "$err_file"
  if ! state_lock_release "$lock_dir" && (( mutate_status == 0 )); then
    echo "state_mutate: failed to release lock: $lock_dir" >&2
    return 1
  fi

  # HOK-3182: a workflow-state edit typed into an interactive shell is an
  # operator touch. The monitor and every tool it spawns run non-interactive.
  if (( mutate_status == 0 )) && [[ $- == *i* && "$(basename "$state_path")" == "workflow-state.json" ]]; then
    local touch_issue="" arg_prev="" arg
    for arg in "$@"; do
      if [[ "$arg_prev" == "--arg-issue" ]]; then touch_issue="$arg"; break; fi
      if [[ "$arg_prev" == "--arg" && "$arg" == "issue" ]]; then arg_prev="--arg-issue"; continue; fi
      arg_prev="$arg"
    done
    operator_touch_record "$(dirname "$state_path")" "state-edit" "$touch_issue" "state_mutate $(basename "$state_path")" || true
  fi

  return "$mutate_status"
}

# HOK-3222 / HOK-3373: the shell seam of the task-record write guard
# (shared/lib/task-record-write-guard.ts). For a workflow-state.json write,
# run tools/validate-task-record-write.ts on <before> (the live file, read
# under state_mutate's lock) and <candidate> (jq's output):
#   - the settlement gate (shared/lib/task-settlement.ts) reverts control
#     writes against a settled run, or against a run other than the one the
#     writer names in WAVEMILL_EXPECTED_RUN_ID (`issue=runId[,...]`), by
#     rewriting <candidate> in place; refusals go to mutator-rejections.jsonl;
#   - schema violations go to <state dir>/state-schema-violations.jsonl,
#     stderr and the observer (HOK-3222 shadow).
#
# Returns the tool's status: 0 clean (or skipped), 2 violations, 3 gate
# reverted, other = the check could not run. Node type stripping only, never
# the tsx loader (HOK-3206 hot path): a host without strip support skips the
# check. Invoked with `command node` so test doubles for `npx`/`node` never
# see it. WAVEMILL_TASK_RECORD_WRITE_VALIDATE_SHADOW=0 skips only the schema
# half; WAVEMILL_SETTLEMENT_GATE_SHADOW=1 keeps the gate log-only.
_wavemill_validate_task_record_write() {
  local state_path="$1" candidate="$2"
  [[ "$(basename "$state_path")" == "workflow-state.json" ]] || return 0
  local tool_dir="${WAVEMILL_INSTALL_DIR:-}"
  if [[ -z "$tool_dir" ]]; then
    tool_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." 2>/dev/null && pwd)" || return 0
  fi
  local tool="$tool_dir/tools/validate-task-record-write.ts"
  [[ -f "$tool" ]] || return 0
  local -a extra=()
  [[ -n "${WAVEMILL_EXPECTED_RUN_ID:-}" ]] && extra+=(--expected-run-id "$WAVEMILL_EXPECTED_RUN_ID")
  node --experimental-strip-types --no-warnings "$tool" \
    --before "$state_path" --after "$candidate" --state-path "$state_path" ${extra[@]+"${extra[@]}"} >&2
}

# operator_touch_record <wavemill_dir> <kind> [issue] [detail]
# Append one touch to <wavemill_dir>/operator-touches.jsonl (HOK-3182). Same
# shape as `appendOperatorTouch` in shared/lib/operator-intervention.ts;
# the reader classifies entries that carry no `class`. Best-effort, lock-free.
operator_touch_record() {
  local wavemill_dir="$1" kind="$2" issue="${3:-}" detail="${4:-}"
  [[ -n "$wavemill_dir" && -n "$kind" ]] || return 0
  command -v jq >/dev/null 2>&1 || return 0
  mkdir -p "$wavemill_dir" 2>/dev/null || return 0
  jq -cn \
    --arg at "$(date -u +"%Y-%m-%dT%H:%M:%SZ")" --arg kind "$kind" \
    --arg issue "$issue" --arg actor "${USER:-}" --arg detail "$detail" \
    '{at: $at, kind: $kind}
      + (if $issue == "" then {} else {issue: $issue} end)
      + (if $actor == "" then {} else {actor: $actor} end)
      + (if $detail == "" then {} else {detail: $detail} end)' \
    >> "$wavemill_dir/operator-touches.jsonl" 2>/dev/null || true
}

# mill_label_write_record <pr_number> <label> <labeled|unlabeled>
# Shell twin of `recordMillLabelWrite` (shared/lib/label-write-ledger.ts):
# record a label write made by a mill process so the reliability report does
# not count it as a human label edit. No-op outside a mill session.
mill_label_write_record() {
  local pr_number="$1" label="$2" action="$3"
  [[ -n "${WAVEMILL_SESSION:-${SESSION:-}}" && -n "${REPO_DIR:-}" && -n "$pr_number" && -n "$label" ]] || return 0
  command -v jq >/dev/null 2>&1 || return 0
  local wavemill_dir="${REPO_DIR}/.wavemill"
  mkdir -p "$wavemill_dir" 2>/dev/null || return 0
  jq -cn \
    --arg at "$(date -u +"%Y-%m-%dT%H:%M:%SZ")" --argjson pr "$pr_number" \
    --arg label "$label" --arg action "$action" --arg session "${WAVEMILL_SESSION:-${SESSION:-}}" \
    '{at: $at, prNumber: $pr, label: $label, action: $action, writer: "mill", session: $session}' \
    >> "$wavemill_dir/label-writes.jsonl" 2>/dev/null || true
}

terminal_task_tombstone_matches() {
  local issue="${1:-}" pr="${2:-}" branch="${3:-}" worktree="${4:-}" run_epoch="${5:-}"
  [[ -n "$issue" && -n "${STATE_FILE:-}" && -f "$STATE_FILE" ]] || return 1
  if jq -e \
    --arg issue "$issue" \
    --arg pr "$pr" \
    --arg branch "$branch" \
    --arg worktree "$worktree" \
    --arg runEpoch "$run_epoch" '
    (.tasks[$issue] == null) and
    (((.terminalTaskTombstones // {}) | to_entries
      | map(select(
          (.value.issue // "") == $issue
          and (
            ($pr != "" and ((.value.prNumber // "") | tostring) == $pr)
            or ($branch != "" and (.value.branch // "") == $branch)
            or ($worktree != "" and (.value.worktree // "") == $worktree)
          )
          and (((.value.runEpoch // "") == "") or ($runEpoch == "") or ((.value.runEpoch // "") == $runEpoch))
        ))
      | length) > 0)' "$STATE_FILE" >/dev/null 2>&1; then
    return 0
  fi
  # HOK-3190: archived tombstones live in .wavemill/state-archive/tombstones.jsonl.
  # Fallback is off the hot path (cleanup/discovery branches only).
  _terminal_task_tombstone_matches_archive "$issue" "$pr" "$branch" "$worktree" "$run_epoch"
}

_terminal_task_tombstone_matches_archive() {
  local issue="$1" pr="$2" branch="$3" worktree="$4" run_epoch="$5"
  local archive_file
  archive_file="$(dirname "${STATE_FILE:-}")/.wavemill/state-archive/tombstones.jsonl"
  [[ -f "$archive_file" ]] || return 1
  jq --slurp -e \
    --arg issue "$issue" \
    --arg pr "$pr" \
    --arg branch "$branch" \
    --arg worktree "$worktree" \
    --arg runEpoch "$run_epoch" \
    '
      . as $rows
      | ($rows | map(select(
          (.issue // "") == $issue
          and (
            ($pr != "" and ((.prNumber // "") | tostring) == $pr)
            or ($branch != "" and (.branch // "") == $branch)
            or ($worktree != "" and (.worktree // "") == $worktree)
          )
          and (((.runEpoch // "") == "") or ($runEpoch == "") or ((.runEpoch // "") == $runEpoch))
        )) | length) > 0
    ' <(awk 'NF' "$archive_file" | jq -s '.') >/dev/null 2>&1
}

_state_archive_trim_tool_path() {
  local base="${WAVEMILL_INSTALL_DIR:-}"
  [[ -z "$base" ]] && base="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
  printf '%s/tools/migrate-state-archive.ts\n' "$base"
}

# HOK-3203: enforce hot state byte cap by iteratively compacting and trimming
enforce_hot_state_byte_cap_if_needed() {
  [[ -n "${STATE_FILE:-}" && -f "$STATE_FILE" ]] || return 0
  local byte_cap="${WAVEMILL_HOT_STATE_BYTE_CAP:-500000}"
  local file_size
  file_size="$(wc -c < "$STATE_FILE" 2>/dev/null || echo 0)"
  [[ "$file_size" =~ ^[0-9]+$ ]] || file_size=0
  if (( file_size <= byte_cap )); then
    return 0
  fi
  local tool
  tool="$(_state_archive_trim_tool_path)"
  [[ -f "$tool" ]] || return 0
  local -a args=(--state-file "$STATE_FILE" --quiet --byte-cap "$byte_cap" --compact-kept --keep-floor 10)
  [[ -n "${WAVEMILL_STATE_ARCHIVE_MAX_AGE_DAYS:-}" ]] \
    && args+=(--max-age-days "$WAVEMILL_STATE_ARCHIVE_MAX_AGE_DAYS")
  wavemill_run_tool "$tool" "${args[@]}" 2>/dev/null || true
}

write_terminal_task_history_record() {
  local issue="$1" record_json="$2"
  [[ -n "$issue" && -n "$record_json" && -n "${STATE_FILE:-}" && -f "$STATE_FILE" ]] || return 1

  # HOK-3203: compact the record before writing to hot state
  local record_hot
  record_hot="$(jq -c '{
    archived: true,
    schemaVersion,
    issue,
    slug,
    branch,
    worktree,
    prNumber,
    workflowOutcome,
    resourceDisposition,
    challengePairId,
    challengeRole,
    runEpoch,
    attempt,
    actor,
    command,
    createdAt,
    decisionStatus,
    decisionReason
  } + (if has("postReapEval") then {postReapEval} else {} end)' <<<"$record_json")" || return 1

  local rc
  state_mutate "$STATE_FILE" '
    .terminalTaskHistory.tasks[$issue] = $record
    | if (($record.challengePairId // "") != "" and ($record.challengeRole // "") != "") then
        .terminalTaskHistory.challengePairs[$record.challengePairId][$record.challengeRole] = $record
      else .
      end
    | .updated = (now | todateiso8601)' \
    --arg issue "$issue" \
    --argjson record "$record_hot"
  rc=$?
  # HOK-3203: enforce byte cap
  enforce_hot_state_byte_cap_if_needed || true
  return "$rc"
}

write_terminal_task_tombstone() {
  local issue="$1" actor="${2:-wavemill}" command="${3:-cleanup_completed_task}" decision_status="${4:-reaped}" decision_reason="${5:-}"
  local task_json tombstone key tombstone_hot archive_file
  [[ -n "$issue" && -n "${STATE_FILE:-}" && -f "$STATE_FILE" ]] || return 1
  task_json="$(jq -c --arg issue "$issue" '.tasks[$issue] // empty' "$STATE_FILE" 2>/dev/null)" || return 1
  [[ -n "$task_json" ]] || return 1

  # Build full tombstone (HOK-3203: full form for archive)
  tombstone="$(jq -cn \
    --arg issue "$issue" \
    --arg actor "$actor" \
    --arg command "$command" \
    --arg decisionStatus "$decision_status" \
    --arg decisionReason "$decision_reason" \
    --arg now "$(date -u +"%Y-%m-%dT%H:%M:%SZ")" \
    --argjson task "$task_json" '
    ($task.lifecycle // {}) as $l
    | ($l.launchContract // {}) as $contract
    | ($l.deliveryEvidence // {}) as $delivery
    | {
        schemaVersion: 1,
        issue: $issue,
        slug: ($task.slug // ""),
        branch: ($task.branch // ""),
        worktree: ($task.worktree // ""),
        prNumber: (($task.pr // $delivery.prNumber // "") | tostring),
        workflowOutcome: ($l.workflowOutcome // $task.status // ""),
        resourceDisposition: ($l.resourceDisposition // ""),
        challengePairId: ($task.challengePairId // ""),
        challengeRole: ($task.challengeRole // ""),
        runEpoch: ($contract.runEpoch // ""),
        attempt: (($task.attempt // $l.attempt // "") | tostring),
        runId: ($task.runId // ""),
        linearSyncedState: ($task.linearSyncedState // ""),
        actor: $actor,
        command: $command,
        createdAt: $now,
        decisionStatus: $decisionStatus,
        decisionReason: $decisionReason,
        cleanupDecision: ($l.cleanupEpisode // null),
        deliveryEvidence: $delivery,
        task: $task
      }')" || return 1
  key="$(jq -r '[.issue, (if .prNumber != "" then .prNumber else .branch end), (if .runEpoch != "" then .runEpoch else "no-epoch" end), (if .attempt != "" then .attempt else "no-attempt" end)] | join("|")' <<<"$tombstone" 2>/dev/null)" || return 1

  # 1. Append full tombstone to archive (HOK-3203)
  archive_file="$(dirname "$(dirname "$STATE_FILE")")/.wavemill/state-archive/tombstones.jsonl"
  mkdir -p "$(dirname "$archive_file")" 2>/dev/null || true
  printf '%s\n' "$tombstone" >> "$archive_file" || true

  # 2. Create compact tombstone for hot state (HOK-3203)
  tombstone_hot="$(jq -c '{
    archived: true,
    schemaVersion,
    issue,
    slug,
    branch,
    worktree,
    prNumber,
    workflowOutcome,
    resourceDisposition,
    challengePairId,
    challengeRole,
    runEpoch,
    attempt,
    actor,
    command,
    createdAt,
    decisionStatus,
    decisionReason
  } + (if (.runId // "") != "" then {runId} else {} end)
    + (if (.linearSyncedState // "") != "" then {linearSyncedState} else {} end)
    + (if has("postReapEval") then {postReapEval} else {} end)' <<<"$tombstone")" || return 1

  # 3. Write compact form to hot state (HOK-3203)
  local rc
  state_mutate "$STATE_FILE" '
    .terminalTaskTombstones[$key] = $tombstone
    | .terminalTaskHistory.tasks[$issue] = $tombstone
    | if (($tombstone.challengePairId // "") != "" and ($tombstone.challengeRole // "") != "") then
        .terminalTaskHistory.challengePairs[$tombstone.challengePairId][$tombstone.challengeRole] = $tombstone
      else .
      end
    | .updated = (now | todateiso8601)' \
    --arg key "$key" \
    --arg issue "$issue" \
    --argjson tombstone "$tombstone_hot"
  rc=$?

  # 4. Enforce byte cap (HOK-3203)
  enforce_hot_state_byte_cap_if_needed || true
  return "$rc"
}

# ============================================================================
# TASK STATE LEDGER
# ============================================================================

task_lifecycle_jq_defs() {
  cat <<'JQ'
def wm_terminal_status:
  (.status // "") as $status
  | (.phase // "") as $phase
  | (["merged","complete","completed","completed-external","closed","done","aborted","superseded"] | index($status)) != null
    or $status == "error"
    or ($phase | IN("done","closed","aborted","error","superseded"));

def wm_workflow_outcome:
  (.status // "") as $status
  | (.phase // "") as $phase
  | if $status == "merged" or $phase == "done" then "merged"
    elif ($status | IN("closed","complete","completed","completed-external","done","superseded")) or ($phase | IN("closed","superseded")) then "closed"
    elif $status == "aborted" or $phase == "aborted" then "aborted"
    elif $status == "error" or $phase == "error" then "error"
    else "active"
    end;

def wm_orphan_stub:
  ((.phase // "") == "") and ((.status // "") == "") and ((.slug // "") == "")
  and ((.lifecycle // null) == null);

def wm_resource_disposition:
  (.lifecycle.resourceDisposition // "") as $disposition
  | if $disposition | IN("allocated","released","retained","reaping","reaped","verification-required") then $disposition
    elif ((.executionOwner // "task") == "queue" and (.paneState // "active") == "released") or (.paneState // "") == "released" then "released"
    elif wm_terminal_status then "verification-required"
    elif wm_orphan_stub then "orphan"
    else "allocated"
    end;

def wm_retention_required:
  (wm_workflow_outcome != "active") and (wm_resource_disposition | IN("allocated","retained","verification-required"));

def wm_has_retention:
  ((.lifecycle.retention.reason // "") | type == "string" and length > 0);

def wm_lifecycle_retention_required:
  ((.workflowOutcome // "active") != "active") and ((.resourceDisposition // "") | IN("allocated","retained","verification-required"));

def wm_lifecycle_has_retention:
  ((.retention.reason // "") | type == "string" and length > 0);

# Ensure a terminal lifecycle object carries a retention block. Operates on the
# lifecycle object; $task supplies the evidence fields (status/phase/paneState/
# executionOwner). This is the one lifecycle helper for shell writers that set
# terminal outcomes.
def wm_ensure_terminal_retention($actor; $task):
  . as $lifecycle
  | if ($lifecycle | wm_lifecycle_retention_required) and ($lifecycle | wm_lifecycle_has_retention | not) then
      .resourceDisposition = "verification-required"
      | .retention = {
          reason: "verification-required",
          policy: "manual-verification-required",
          actor: $actor,
          timestamp: (now | todateiso8601),
          evidence: {
            status: ($task.status // null),
            phase: ($task.phase // null),
            paneState: ($task.paneState // null),
            executionOwner: ($task.executionOwner // null)
          }
        }
      | .verificationRequiredReason = "terminal-resource-retention-unexplained"
    else .
    end;

def wm_ensure_terminal_retention($actor):
  wm_ensure_terminal_retention($actor; .);

def wm_normalized_lifecycle($baseBranch; $baseSha; $integrationMode; $mergeExecutor; $mergeMethod; $remoteDeletionAllowed; $challengeRole; $challengePair; $session; $runEpoch; $windowId; $requireConfirm; $baseBranchSource; $requireConfirmSource; $mergeMethodSource; $actor):
  . as $task
  | ($task.lifecycle // {}) as $l
  | ($task | wm_workflow_outcome) as $outcome
  | ($task | wm_resource_disposition) as $disposition
  | ($l.launchContract // {
      baseBranch: $baseBranch,
      baseSha: $baseSha,
      integrationMode: $integrationMode,
      mergeExecutor: (if ($mergeExecutor // "") | IN("tend","operator","none") then $mergeExecutor else null end),
      mergeMethod: $mergeMethod,
      requireConfirm: ($requireConfirm == "true"),
      remoteBranchDeletionPolicy: {
        allowed: ($remoteDeletionAllowed == "true"),
        mode: (if $remoteDeletionAllowed == "true" then "merged-pr-task-branch" else "manual-verification" end),
        source: "cleanup_remote_task_branch"
      },
      challengeRole: $challengeRole,
      challengePairId: $challengePair,
      session: $session,
      runEpoch: $runEpoch,
      windowId: $windowId,
      provenance: {
        baseBranch: $baseBranchSource,
        requireConfirm: $requireConfirmSource,
        mergeMethod: $mergeMethodSource,
        remoteBranchDeletionPolicy: "launch-contract"
      }
    } | with_entries(select(.value != null))) as $contract
  | ($l.deliveryEvidence // {}) as $delivery
  | ($l + {
      schemaVersion: 1,
      workflowOutcome: $outcome,
      resourceDisposition: $disposition,
      launchContract: $contract,
      deliveryEvidence: $delivery
    })
  | wm_ensure_terminal_retention($actor; $task);

def wm_slot_consumes:
  (wm_resource_disposition | IN("allocated","reaping"));
JQ
}

task_lifecycle_jq_filter() {
  local body="$1"
  printf '%s\n%s\n' "$(task_lifecycle_jq_defs)" "$body"
}

task_lifecycle_effective_base_sha() {
  local base_branch="${1:-${BASE_BRANCH:-}}"
  local ref=""
  [[ -n "${RESOLVED_BASE_SHA:-}" ]] && { printf '%s\n' "$RESOLVED_BASE_SHA"; return 0; }
  [[ -n "${WAVEMILL_RESOLVED_BASE_SHA:-}" ]] && { printf '%s\n' "$WAVEMILL_RESOLVED_BASE_SHA"; return 0; }
  [[ -n "${RESOLVED_BASE_REF:-}" ]] && ref="$RESOLVED_BASE_REF"
  [[ -z "$ref" && -n "$base_branch" ]] && ref="origin/$base_branch"
  [[ -n "$ref" && -n "${REPO_DIR:-}" ]] || return 0
  git -C "$REPO_DIR" rev-parse --verify "${ref}^{commit}" 2>/dev/null || true
}

# HOK-3373 (D30): the shell lifecycle writer. It goes through
# task_state_mutate_existing, so a cleanup step that runs after the row was
# reaped never recreates it as a lifecycle-only stub (HOK-3125), and through
# state_mutate's settlement gate, so a workflowOutcome it passes cannot
# re-settle a settled run (resourceDisposition / retention are cleanup fields
# and always land).
set_task_lifecycle_disposition() {
  local issue="$1" workflow_outcome="${2:-}" resource_disposition="${3:-}" reason="${4:-}" actor="${5:-wavemill}"
  [[ -n "$issue" && -n "$resource_disposition" ]] || return 1
  [[ -n "${STATE_FILE:-}" && -f "$STATE_FILE" ]] || return 1
  task_state_mutate_existing "$issue" '
    . as $task
    | (.lifecycle // {}) as $l
    | .lifecycle = ($l + {
        schemaVersion: 1,
        workflowOutcome: (if $workflowOutcome != "" then $workflowOutcome else ($l.workflowOutcome // "active") end),
        resourceDisposition: $resourceDisposition
      })
    | if $reason != "" then
        .lifecycle.retention = {
          reason: $reason,
          policy: "manual-verification-required",
          actor: $actor,
          timestamp: (now | todateiso8601)
        }
      else .
      end
    | .lifecycle |= wm_ensure_terminal_retention("set_task_lifecycle_disposition"; $task)
    | .updated = (now | todateiso8601)' \
    --arg workflowOutcome "$workflow_outcome" \
    --arg resourceDisposition "$resource_disposition" \
    --arg reason "$reason" \
    --arg actor "$actor"
}

get_task_resource_disposition() {
  local issue="$1"
  [[ -n "${STATE_FILE:-}" && -f "$STATE_FILE" ]] || { printf 'allocated\n'; return 0; }
  jq -r --arg issue "$issue" "$(task_lifecycle_jq_filter '(.tasks[$issue] // {}) | wm_resource_disposition')" "$STATE_FILE" 2>/dev/null || printf 'allocated\n'
}

slot_consuming_task_count() {
  [[ -n "${STATE_FILE:-}" && -f "$STATE_FILE" ]] || { printf '0\n'; return 0; }
  jq -r "$(task_lifecycle_jq_filter '(.tasks // {}) | to_entries | map(select(.value | wm_slot_consumes)) | length')" "$STATE_FILE" 2>/dev/null || printf '0\n'
}

slot_consuming_challenger_task_count() {
  [[ -n "${STATE_FILE:-}" && -f "$STATE_FILE" ]] || { printf '0\n'; return 0; }
  jq -r "$(task_lifecycle_jq_filter '(.tasks // {}) | to_entries | map(select((.value.challengeRole // "") == "challenger") | select(.value | wm_slot_consumes)) | length')" "$STATE_FILE" 2>/dev/null || printf '0\n'
}

# List task issue keys whose entries are orphan stubs (HOK-3125): no phase,
# status, slug or lifecycle. These are typically created by a raw post-reap
# .tasks[$issue].x = ... write; the counter now treats them as non-consuming,
# and the monitor warns once per issue so operators can trace the source.
orphan_stub_task_ids() {
  [[ -n "${STATE_FILE:-}" && -f "$STATE_FILE" ]] || return 0
  jq -r "$(task_lifecycle_jq_filter '(.tasks // {}) | to_entries | map(select(.value | wm_orphan_stub) | .key) | .[]')" "$STATE_FILE" 2>/dev/null || true
}

# task_state_entry_exists <issue>
# Returns 0 when .tasks[$issue] exists in STATE_FILE, non-zero otherwise.
task_state_entry_exists() {
  local issue="$1"
  [[ -n "$issue" && -n "${STATE_FILE:-}" && -f "$STATE_FILE" ]] || return 1
  jq -e --arg issue "$issue" '.tasks[$issue] != null' "$STATE_FILE" >/dev/null 2>&1
}

# task_state_mutate_existing <issue> <task-filter> [jq args...]
# Applies <task-filter> to .tasks[$issue] ONLY if the entry exists (HOK-3125).
# Writers that can run after a task has been reaped (background eval,
# job-poll completions, retry bookkeeping) must use this helper instead of raw
# `.tasks[$issue].x = ...` writes. A raw write re-creates a phase/status-less
# stub that counts against mill slots. Returns state_mutate's status. Inside
# <task-filter>, `.` is the task object, not the state root; the caller does
# not need to pre-declare `--arg issue`.
task_state_mutate_existing() {
  local issue="$1" filter="$2"
  shift 2
  [[ -n "$issue" && -n "${STATE_FILE:-}" && -f "$STATE_FILE" ]] || return 1
  local rc
  state_mutate "$STATE_FILE" \
    "$(task_lifecycle_jq_filter "if .tasks[\$issue] then .tasks[\$issue] |= ($filter) else . end")" \
    --arg issue "$issue" "$@"
  rc=$?
  # HOK-3190: re-read this task's pass snapshot entries so reads later in the
  # pass see the written row. No-op when the monitor's pass snapshot is not
  # active (standalone CLI, test harness).
  if declare -F pass_snapshot_refresh_task >/dev/null 2>&1; then
    pass_snapshot_refresh_task "$issue" 2>/dev/null || true
  fi
  return "$rc"
}

# record_post_reap_eval_outcome <issue> <completed|failed>
# Audit-only annotation for late eval completions that arrived after the
# task was reaped (HOK-3125). Writes into terminalTaskHistory.tasks[$issue]
# (and the pair mirror when challengePairId/challengeRole are set) without
# ever creating an entry. Nothing currently reads postReapEval; it exists so
# operators can trace why a merged/aborted task saw a late eval race.
record_post_reap_eval_outcome() {
  local issue="$1" outcome="${2:-completed}" decision_json="${3:-}"
  [[ -n "$issue" && -n "${STATE_FILE:-}" && -f "$STATE_FILE" ]] || return 0
  case "$outcome" in completed|failed) ;; *) return 0 ;; esac
  local failure_kind="" decision_class="" decision_attribution="" decision_next_action=""
  if [[ -n "$decision_json" ]] && jq -e '.failureKind' <<<"$decision_json" >/dev/null 2>&1; then
    # HOK-3255: carry the failure-policy decision (kind/class/attribution/
    # next action) into the post-reap audit so a reaped task's late eval
    # failure stays unattributed-but-visible with its operator hint.
    failure_kind="$(jq -r '.failureKind' <<<"$decision_json")"
    decision_class="$(jq -r '.class' <<<"$decision_json")"
    decision_attribution="$(jq -r '.attribution' <<<"$decision_json")"
    decision_next_action="$(jq -r '.nextAction // ""' <<<"$decision_json")"
  fi
  state_mutate "$STATE_FILE" '
    if .terminalTaskHistory.tasks[$issue] then
      .terminalTaskHistory.tasks[$issue].postReapEval = (
        { outcome: $outcome, recordedAt: (now | todateiso8601) }
        | if $failureKind != "" then
            .decision = { failureKind: $failureKind, class: $decisionClass, attribution: $decisionAttribution, nextAction: $decisionNextAction }
          else . end
      )
      | (.terminalTaskHistory.tasks[$issue].challengePairId // "") as $pair
      | (.terminalTaskHistory.tasks[$issue].challengeRole // "") as $role
      | if $pair != "" and $role != "" and .terminalTaskHistory.challengePairs[$pair][$role] then
          .terminalTaskHistory.challengePairs[$pair][$role].postReapEval = (
            { outcome: $outcome, recordedAt: (now | todateiso8601) }
            | if $failureKind != "" then
                .decision = { failureKind: $failureKind, class: $decisionClass, attribution: $decisionAttribution, nextAction: $decisionNextAction }
              else . end
          )
        else . end
    else . end
  ' --arg issue "$issue" --arg outcome "$outcome" \
    --arg failureKind "$failure_kind" --arg decisionClass "$decision_class" \
    --arg decisionAttribution "$decision_attribution" --arg decisionNextAction "$decision_next_action" \
    >/dev/null 2>&1 || true

  return 0
}

# drop_tombstoned_eval_stubs
# Remove .tasks[k] entries that are pure eval/bookkeeping stubs recreated by
# a post-reap raw writer AND whose k has a matching tombstone or terminal
# history record (HOK-3125). Two safety gates:
#   1. every key in the entry must be in the eval/bookkeeping allowlist, and
#   2. terminal history or a tombstone must exist for that issue.
# Prints the dropped issue ids (one per line), or nothing on no-op.
drop_tombstoned_eval_stubs() {
  [[ -n "${STATE_FILE:-}" && -f "$STATE_FILE" ]] || return 0
  local candidates candidate keep dropped=""
  candidates="$(jq -r "$(task_lifecycle_jq_filter '
    (.tasks // {}) | to_entries
    | map(select(
        (.value | wm_orphan_stub)
        and ((.value | keys) - ["evalCompleted","evalFailed","evalHardFailureRetryCount","evalRunning","updated","rehydration"] | length == 0)
      ))
    | .[].key
  ')" "$STATE_FILE" 2>/dev/null || true)"
  [[ -n "$candidates" ]] || return 0
  while IFS= read -r candidate; do
    [[ -n "$candidate" ]] || continue
    keep=1
    if jq -e --arg k "$candidate" '.terminalTaskHistory.tasks[$k] != null' "$STATE_FILE" >/dev/null 2>&1; then
      keep=0
    elif jq -e --arg k "$candidate" '(.terminalTaskTombstones // {}) | to_entries | any(.value.issue == $k)' "$STATE_FILE" >/dev/null 2>&1; then
      keep=0
    fi
    if (( keep == 0 )); then
      dropped+="$candidate"$'\n'
    fi
  done <<<"$candidates"
  [[ -n "$dropped" ]] || return 0
  local dropped_json
  dropped_json="$(printf '%s' "$dropped" | jq -R -s -c 'split("\n") | map(select(length > 0))')"
  state_mutate "$STATE_FILE" '
    reduce ($ids[]) as $k (.; del(.tasks[$k]))
    | .updated = (now | todateiso8601)
  ' --argjson ids "$dropped_json" >/dev/null 2>&1 || true
  printf '%s' "$dropped"
  return 0
}

# Keep common-library consumers (startup and cleanup paths) on the same safe
# state-read contract as the monitor, which replaces this fallback with its
# pass-aware implementation after sourcing this file.
if ! declare -F read_state_value >/dev/null 2>&1; then
read_state_value() {
  local default="$1"
  shift
  local value

  if [[ ! -r "${STATE_FILE:-}" || ! -s "${STATE_FILE:-}" ]]; then
    printf '%s\n' "$default"
    return 0
  fi

  if value=$(jq -r "$@" "${STATE_FILE:-}" 2>/dev/null); then
    printf '%s\n' "$value"
  else
    printf '%s\n' "$default"
  fi
}
fi

get_task_meta() {
  local issue="$1" field="$2"
  read_state_value "" --arg issue "$issue" --arg field "$field" \
    '.tasks[$issue][$field] // empty'
}

is_challenge_task() {
  local issue="$1"
  [[ "$(get_task_meta "$issue" "challenge")" == "true" ]]
}

# HOK-3537: the sibling's PR, from the one lookup in
# shared/lib/challenge-sibling.ts (live row, terminal history, tombstones,
# pair history). A merged sibling is usually reaped before the surviving arm
# asks, so the answer must not depend on the sibling's row still existing.
# Prints the PR number, or nothing when none is known (status 0 either way, so
# `set -e` callers keep the old contract); returns 1 only without state.
get_challenge_sibling_pr() {
  local issue="$1"
  [[ -n "$issue" && -n "${STATE_FILE:-}" && -f "$STATE_FILE" ]] || return 1
  wavemill_run_tool challenge-sibling-pr.ts --issue "$issue" --state-file "$STATE_FILE" \
    --repo-dir "${REPO_DIR:-$PWD}" 2>/dev/null || true
}

# Check if a challenge task's sibling PR was merged.
# Returns 0 if merged, 1 if not merged or unavailable.
check_challenge_sibling_merged() {
  local issue="$1"
  local sibling_pr

  sibling_pr=$(get_challenge_sibling_pr "$issue")
  [[ -z "$sibling_pr" ]] && return 1

  validate_pr_merge "$sibling_pr"
}

get_task_execution_owner() {
  local issue="$1" owner=""
  if [[ -n "${STATE_FILE:-}" && -f "$STATE_FILE" ]]; then
    owner="$(jq -r --arg issue "$issue" '.tasks[$issue].executionOwner // "task"' "$STATE_FILE" 2>/dev/null || echo "task")"
  fi
  case "$owner" in
    task|queue|reconciliation) printf '%s\n' "$owner" ;;
    *) printf '%s\n' "task" ;;
  esac
}

get_task_pane_state() {
  local issue="$1" pane_state=""
  if [[ -n "${STATE_FILE:-}" && -f "$STATE_FILE" ]]; then
    pane_state="$(jq -r --arg issue "$issue" '.tasks[$issue].paneState // "active"' "$STATE_FILE" 2>/dev/null || echo "active")"
  fi
  case "$pane_state" in
    active|released|rehydrating) printf '%s\n' "$pane_state" ;;
    *) printf '%s\n' "active" ;;
  esac
}

# HOK-3453: the one rule for a Ready result's merge-queue state. Prints the
# recorded `.artifacts.queueState` (values declared in shared/lib/merge-queue.ts
# MERGE_QUEUE_STATES), or `ready` when none is recorded on a completed pass/warn
# result, or nothing otherwise (missing file, not completed, failing verdict).
ready_result_queue_state() {
  local result_file="$1"
  [[ -f "$result_file" ]] || return 0
  jq -r '
    if (.artifacts.queueState // "") != "" then .artifacts.queueState
    elif .status == "completed" and (.artifacts.verdict == "pass" or .artifacts.verdict == "warn") then "ready"
    else empty
    end
  ' "$result_file" 2>/dev/null || true
}

set_task_queue_owned() {
  local issue="$1" capsule_digest="${2:-}" handoff_at="${3:-}"
  [[ -n "$handoff_at" ]] || handoff_at="$(date +%s)"
  [[ -n "${STATE_FILE:-}" && -f "$STATE_FILE" ]] || return 1
  state_mutate "$STATE_FILE" \
    '(.tasks[$issue] // {}) as $existing
     | .tasks[$issue] = ($existing + {
         executionOwner: "queue",
         paneState: "released",
         queueHandoffAt: ($handoffAt | tonumber),
         capsuleDigest: $capsuleDigest,
         updated: (now | todate)
       })
     | .tasks[$issue].lifecycle = ((.tasks[$issue].lifecycle // {}) + {
         schemaVersion: 1,
         workflowOutcome: (.tasks[$issue].lifecycle.workflowOutcome // "active"),
         resourceDisposition: "released"
       })' \
    --arg issue "$issue" \
    --arg capsuleDigest "$capsule_digest" \
    --arg handoffAt "$handoff_at"
}

set_task_reconciliation_owned() {
  local issue="$1"
  [[ -n "${STATE_FILE:-}" && -f "$STATE_FILE" ]] || return 1
  state_mutate "$STATE_FILE" \
    '(.tasks[$issue] // {}) as $existing
     | .tasks[$issue] = ($existing + {
         executionOwner: "reconciliation",
         paneState: "rehydrating",
         updated: (now | todate)
       })
     | .tasks[$issue].lifecycle = ((.tasks[$issue].lifecycle // {}) + {
         schemaVersion: 1,
         workflowOutcome: (.tasks[$issue].lifecycle.workflowOutcome // "active"),
         resourceDisposition: "allocated"
       })' \
    --arg issue "$issue"
}

set_task_task_owned() {
  local issue="$1" pane_state="${2:-active}"
  [[ "$pane_state" == "active" || "$pane_state" == "rehydrating" || "$pane_state" == "released" ]] || pane_state="active"
  [[ -n "${STATE_FILE:-}" && -f "$STATE_FILE" ]] || return 1
  state_mutate "$STATE_FILE" \
    '(.tasks[$issue] // {}) as $existing
     | .tasks[$issue] = ($existing + {
         executionOwner: "task",
         paneState: $paneState,
         updated: (now | todate)
       })
     | .tasks[$issue].lifecycle = ((.tasks[$issue].lifecycle // {}) + {
         schemaVersion: 1,
         workflowOutcome: (.tasks[$issue].lifecycle.workflowOutcome // "active"),
         resourceDisposition: (if $paneState == "released" then "released" else "allocated" end)
       })' \
    --arg issue "$issue" \
    --arg paneState "$pane_state"
}

task_worktree_release_safety() {
  local wt_dir="${1:-}" task_branch="${2:-}" base_branch="${3:-${BASE_BRANCH:-main}}"
  local dirty_status="" commits_ahead="" identity_check=""

  if [[ -z "$wt_dir" || ! -d "$wt_dir" ]]; then
    printf '%s\n' "git-error"
    return 1
  fi

  identity_check="$(wavemill_task_worktree_identity "$wt_dir")"
  if [[ "$identity_check" != "valid" ]]; then
    printf '%s\n' "orphan-worktree"
    return 1
  fi

  if [[ -z "$task_branch" ]]; then
    task_branch="$(git -C "$wt_dir" branch --show-current 2>/dev/null || true)"
  fi
  if [[ -z "$task_branch" ]]; then
    printf '%s\n' "git-error"
    return 1
  fi
  if ! dirty_status="$(wavemill_worktree_dirty_status "$wt_dir")"; then
    printf '%s\n' "git-error"
    return 1
  fi
  if [[ -n "$dirty_status" ]]; then
    printf '%s\n' "dirty-worktree"
    return 1
  fi
  if ! git -C "$wt_dir" rev-parse --verify --quiet "origin/${task_branch}^{commit}" >/dev/null 2>&1; then
    printf '%s\n' "no-remote-branch"
    return 1
  fi
  if ! commits_ahead="$(git -C "$wt_dir" rev-list --count "origin/${task_branch}..${task_branch}" 2>/dev/null)" \
    || [[ ! "$commits_ahead" =~ ^[0-9]+$ ]]; then
    printf '%s\n' "git-error"
    return 1
  fi
  if (( commits_ahead > 0 )); then
    printf '%s\n' "unpushed-commits"
    return 1
  fi
  printf '%s\n' "ok"
  return 0
}

reconciliation_lease_dir() {
  local state_dir="$1"
  printf '%s\n' "$state_dir/.reconciliation-lease"
}

reconciliation_lease_release() {
  local state_dir="$1" lease_dir
  lease_dir="$(reconciliation_lease_dir "$state_dir")"
  rm -f "$lease_dir/lease.json" 2>/dev/null || true
  rmdir "$lease_dir" 2>/dev/null || true
}

reconciliation_lease_held() {
  local state_dir="$1" lease_dir lease_pid
  lease_dir="$(reconciliation_lease_dir "$state_dir")"
  [[ -d "$lease_dir" ]] || return 1
  lease_pid="$(jq -r '.pid // empty' "$lease_dir/lease.json" 2>/dev/null || true)"
  if [[ "$lease_pid" =~ ^[0-9]+$ ]] && ! kill -0 "$lease_pid" 2>/dev/null; then
    local task_state issue slug wt_dir pane_state target
    task_state=""
    if [[ -n "${STATE_FILE:-}" && -f "$STATE_FILE" ]]; then
      task_state="$(jq -c --arg state_dir "$state_dir" '
        (.tasks // {}) | to_entries[]
        | select((.value.worktree + "/features/" + .value.slug) == $state_dir)
        | {issue:.key, slug:.value.slug, worktree:.value.worktree, paneState:(.value.paneState // "active")}
      ' "$STATE_FILE" 2>/dev/null | head -n 1 || true)"
    fi
    issue="$(jq -r '.issue // empty' <<< "$task_state" 2>/dev/null || true)"
    slug="$(jq -r '.slug // empty' <<< "$task_state" 2>/dev/null || true)"
    wt_dir="$(jq -r '.worktree // empty' <<< "$task_state" 2>/dev/null || true)"
    pane_state="$(jq -r '.paneState // "active"' <<< "$task_state" 2>/dev/null || echo "active")"
    if [[ -n "$issue" && -n "$slug" && "$pane_state" != "rehydrating" ]]; then
      target="$(_tmux_task_window_target "${SESSION:-wavemill}" "$issue" "$slug" "${STATE_FILE:-}" "$wt_dir" 2>/dev/null || true)"
      if [[ -z "$target" ]]; then
        reconciliation_lease_release "$state_dir"
        return 1
      fi
    fi
  fi
  return 0
}

reconciliation_lease_acquire() {
  local state_dir="$1" pr="$2" head="$3" lease_dir lease_file tmp_file
  lease_dir="$(reconciliation_lease_dir "$state_dir")"
  if reconciliation_lease_held "$state_dir"; then
    printf '%s\n' "reconciliation-lease-held"
    return 1
  fi
  if ! mkdir "$lease_dir" 2>/dev/null; then
    printf '%s\n' "reconciliation-lease-held"
    return 1
  fi
  lease_file="$lease_dir/lease.json"
  tmp_file="$lease_dir/lease.json.tmp.$$"
  jq -n \
    --arg pr "$pr" \
    --arg headSha "$head" \
    --arg session "${SESSION:-}" \
    --argjson pid "$$" \
    --argjson acquiredAt "$(date +%s)" \
    '{pr:$pr, headSha:$headSha, session:$session, pid:$pid, acquiredAt:$acquiredAt}' > "$tmp_file" 2>/dev/null \
    && mv "$tmp_file" "$lease_file" 2>/dev/null || {
      rm -f "$tmp_file" 2>/dev/null || true
      rmdir "$lease_dir" 2>/dev/null || true
      printf '%s\n' "reconciliation-lease-write-failed"
      return 1
    }
  printf '%s\n' "ok"
  return 0
}

# Canonical task-state writer (HOK-2900). Before canonicalization the parent
# mill, the startup runner, and the extracted monitor each carried a private
# copy whose semantics had drifted: the parent copy defaulted an omitted
# status to "" and never resolved a traceId (and had no production call site
# left after the monitor extraction), while the monitor copy defaulted to
# "active" and resolved traceId but rebuilt the task object from a fixed
# field literal, silently dropping any stored field missing from its
# allowlist (windowId among them). The startup copy instead collided on
# positional argument 19 (phase there, challengeStage in the monitor). One
# implementation lives here, sourced by all three scopes, so the live startup
# launch writes and monitor runtime writes cannot drift apart again.
#
# Usage:
#   save_task_state <issue> <slug> <branch> <worktree> [pr] [status] [agent]
#     [linearIssue] [challenge] [challengePair] [challengeRole]
#     [challengeModel] [plannerModel] [coderModel] [reviewerModel]
#     [planDepth] [codeDepth] [reviewMode] [challengeStage] [phase]
#     [windowId] [title]
#
# Canonical positional tail: challengeStage (19), phase (20), windowId (21),
# title (22). The monitor passes challengeStage at 19; startup callers pass
# phase and windowId at 20/21 so both live layouts are unambiguous. title at
# 22 is the Linear issue title persisted at launch (HOK-3221); blank preserves
# the existing stored title.
#
# Merge contract: the write is a single atomic state_mutate that overlays only
# the supplied core fields onto the existing task object; every key the writer
# does not understand (phase/window, challenge intent and varied routing,
# retry/evaluation/comparison state, execution metadata, unknown future
# fields) is retained. Blank optional arguments mean "leave the stored value
# unchanged"; pr and status are always written.
#
# Status default: a blank or omitted status argument saves "active" — the
# monitor's live default — instead of an accidental empty status. An explicit
# non-empty status (including terminal and error states) always wins.
#
# traceId is resolved best-effort from the worktree's
# features/<slug>/.trace-context.json, then bugs/<slug>/.trace-context.json
# (HOK-2259); an absent or malformed context never fails the write and never
# erases a traceId already stored in the ledger.
save_task_state() {
  local issue="$1" slug="$2" branch="$3" worktree="$4" pr="${5:-}" status_arg="${6:-}" agent="${7:-}"
  local linear_issue="${8:-$issue}" challenge="${9:-}" challenge_pair="${10:-}" challenge_role="${11:-}" challenge_model="${12:-}"
  local planner_model="${13:-}" coder_model="${14:-}" reviewer_model="${15:-}" plan_depth="${16:-}" code_depth="${17:-}" review_mode="${18:-}"
  local challenge_stage="${19:-}" phase="${20:-}" window_id="${21:-}" title="${22:-}"
  local status="${status_arg:-active}" effective_base_branch effective_base_sha integration_mode merge_method remote_deletion_allowed run_epoch
  local require_confirm base_branch_source require_confirm_source merge_method_source
  if [[ "$challenge" == "true" && -z "$challenge_role" && -n "$challenge_pair" && "$challenge_pair" == "$issue" ]]; then
    challenge_role="primary"
  fi
  if [[ "$challenge" == "true" && -z "$challenge_role" ]]; then
    echo "Error: challengeRole cannot be empty for challenge task $issue (challengePairId '$challenge_pair' does not identify a primary role)" >&2
    return 1
  fi

  # Resolve traceId from the worktree's feature (then bug) directory —
  # best-effort, never fails the state write.
  local _trace_id_for_state="" _dir_prefix _ctx_candidate
  for _dir_prefix in features bugs; do
    _ctx_candidate="$worktree/$_dir_prefix/$slug/.trace-context.json"
    if [[ -f "$_ctx_candidate" ]]; then
      _trace_id_for_state=$(jq -r '.traceId // empty' "$_ctx_candidate" 2>/dev/null || true)
      break
    fi
  done

  effective_base_branch="$(effective_task_base_branch "$issue" 2>/dev/null || printf '%s\n' "${BASE_BRANCH:-}")"
  effective_base_sha="$(task_lifecycle_effective_base_sha "$effective_base_branch" 2>/dev/null || true)"
  # HOK-3102: record the real executor. Legacy contracts carrying
  # "direct-monitor" still parse; this is a free-text field on the wire.
  local _executor
  _executor="$(wavemill_session_merge_executor "${REPO_DIR:-$PWD}")"
  case "$_executor" in
    tend)
      if wavemill_session_has mergeQueue "${REPO_DIR:-$PWD}"; then
        integration_mode="merge-queue"
      else
        integration_mode="tend"
      fi
      ;;
    operator) integration_mode="operator-merge" ;;
    none) integration_mode="no-merge-executor" ;;
    *)     integration_mode="direct-monitor" ;;
  esac
  merge_method="${INTEGRATION_MERGE_METHOD:-squash}"
  require_confirm="${REQUIRE_CONFIRM:-true}"
  [[ "$require_confirm" == "1" ]] && require_confirm="true"
  [[ "$require_confirm" == "0" ]] && require_confirm="false"
  [[ "$require_confirm" == "false" ]] || require_confirm="true"
  base_branch_source="${WAVEMILL_BASE_BRANCH_SOURCE:-runtime-env}"
  require_confirm_source="${WAVEMILL_REQUIRE_CONFIRM_SOURCE:-runtime-env}"
  merge_method_source="${WAVEMILL_MERGE_METHOD_SOURCE:-repo-config}"
  remote_deletion_allowed="${INTEGRATION_DELETE_BRANCH_AFTER_MERGE:-true}"
  [[ "$remote_deletion_allowed" == "1" ]] && remote_deletion_allowed="true"
  [[ "$remote_deletion_allowed" == "0" ]] && remote_deletion_allowed="false"
  [[ "$remote_deletion_allowed" == "true" ]] || remote_deletion_allowed="false"
  run_epoch="${WAVEMILL_RUN_EPOCH:-${RUN_EPOCH:-}}"

  # HOK-3373: a launch (SAVE_TASK_STATE_LAUNCH=1, set by the launch sites
  # only) is a new run. It never relaunches delivered work, never merges into
  # a settled row (that row's outcome, abort markers and PR stay with the old
  # run), and mints a fresh runId. Every other save keeps the row's runId and
  # still refuses to resurrect a reaped row from its tombstone (HOK-3125).
  local launch_mode="${SAVE_TASK_STATE_LAUNCH:-0}" new_run_id new_sdk_run_id=""
  new_run_id="$(attempt_identity_mint_run_id "$issue" "$run_epoch" "$(date +%s)")"
  if [[ "$launch_mode" == "1" ]]; then
    new_sdk_run_id="$(attempt_identity_mint_sdk_run_id)" || return 1
    if task_last_run_delivered "$issue"; then
      if declare -F log_warn >/dev/null 2>&1; then
        log_warn "save_task_state: refusing to relaunch $issue: its last run delivered (settled merged)"
      fi
      return 1
    fi
  elif terminal_task_tombstone_matches "$issue" "$pr" "$branch" "$worktree" "$run_epoch"; then
    if declare -F log_warn >/dev/null 2>&1; then
      log_warn "save_task_state: refusing to recreate terminal task $issue from tombstone history"
    fi
    return 1
  fi

  if ! state_mutate "$STATE_FILE" \
     "$(task_lifecycle_jq_filter '(.tasks[$issue] // {}) as $prior |
      ((($prior.lifecycle.workflowOutcome // "") | IN("merged","closed","aborted")) and $launch == "1") as $newRun |
      (if $newRun then {} else $prior end) as $existing |
      ((($existing.status // "") | IN("merged","complete","completed","completed-external","closed","done","aborted","error","superseded"))
       or (($existing.phase // "") | IN("done","closed","aborted","error","superseded"))) as $existingTerminal |
      (if $statusArg != "" then $statusArg elif $existingTerminal then ($existing.status // "active") else "active" end) as $effectiveStatus |
      .tasks[$issue] = ($existing + {
        slug: $slug,
        branch: $branch,
        worktree: $worktree,
        pr: $pr,
        status: $effectiveStatus,
        linearIssueId: (if $linearIssue != "" then $linearIssue else ($existing.linearIssueId // $issue) end),
        runId: (if ($existing.runId // "") != "" then $existing.runId else $runId end),
        updated: (now | todate)
      })
      | if ($existing.sdkRunId // "") == "" and $launch == "1" then .tasks[$issue].sdkRunId = $sdkRunId else . end
      | if $agent != "" then .tasks[$issue].agent = $agent else . end
      | if $challenge != "" then .tasks[$issue].challenge = ($challenge == "true") else . end
      | if $challengePair != "" then .tasks[$issue].challengePairId = $challengePair else . end
      | if $challengeRole != "" then .tasks[$issue].challengeRole = $challengeRole else . end
      | if $challengeModel != "" then .tasks[$issue].challengeModel = $challengeModel else . end
      | if $challengeStage != "" then .tasks[$issue].challengeStage = $challengeStage else . end
      | if $plannerModel != "" then .tasks[$issue].plannerModel = $plannerModel else . end
      | if $coderModel != "" then .tasks[$issue].coderModel = $coderModel else . end
      | if $reviewerModel != "" then .tasks[$issue].reviewerModel = $reviewerModel else . end
      | if $planDepth != "" then .tasks[$issue].planDepth = $planDepth else . end
      | if $codeDepth != "" then .tasks[$issue].codeDepth = $codeDepth else . end
      | if $reviewMode != "" then .tasks[$issue].reviewMode = $reviewMode else . end
      | if $phase != "" then .tasks[$issue].phase = $phase else . end
      | if $windowId != "" then .tasks[$issue].windowId = $windowId else . end
      | if $title != "" then .tasks[$issue].title = $title else . end
      | if $traceId != "" then .tasks[$issue].traceId = $traceId else . end
      | .tasks[$issue].lifecycle = (.tasks[$issue] | wm_normalized_lifecycle($baseBranch; $baseSha; $integrationMode; $mergeExecutor; $mergeMethod; $remoteDeletionAllowed; $challengeRole; $challengePair; $session; $runEpoch; (.windowId // ""); $requireConfirm; $baseBranchSource; $requireConfirmSource; $mergeMethodSource; "save_task_state"))
      | if ($existing.attempt // null) != null then .tasks[$issue].lifecycle.attempt = $existing.attempt else . end
      | if ($existing.prReconciliation // null) != null then .tasks[$issue].lifecycle.prReconciliation = $existing.prReconciliation else . end
      | if $pr != "" then .tasks[$issue].lifecycle.deliveryEvidence.prNumber = $pr else . end')" \
     --arg issue "$issue" --arg slug "$slug" --arg branch "$branch" \
     --arg worktree "$worktree" --arg pr "$pr" --arg statusArg "$status_arg" --arg agent "$agent" \
     --arg linearIssue "$linear_issue" --arg challenge "$challenge" --arg challengePair "$challenge_pair" \
     --arg challengeRole "$challenge_role" --arg challengeModel "$challenge_model" \
     --arg challengeStage "$challenge_stage" \
     --arg plannerModel "$planner_model" --arg coderModel "$coder_model" --arg reviewerModel "$reviewer_model" \
     --arg planDepth "$plan_depth" --arg codeDepth "$code_depth" --arg reviewMode "$review_mode" \
     --arg phase "$phase" --arg windowId "$window_id" --arg title "$title" \
     --arg traceId "$_trace_id_for_state" \
     --arg baseBranch "$effective_base_branch" --arg baseSha "$effective_base_sha" \
     --arg integrationMode "$integration_mode" --arg mergeExecutor "$_executor" --arg mergeMethod "$merge_method" \
     --arg requireConfirm "$require_confirm" \
     --arg baseBranchSource "$base_branch_source" \
     --arg requireConfirmSource "$require_confirm_source" \
     --arg mergeMethodSource "$merge_method_source" \
     --arg remoteDeletionAllowed "$remote_deletion_allowed" --arg session "${SESSION:-}" \
     --arg runEpoch "$run_epoch" --arg runId "$new_run_id" --arg sdkRunId "$new_sdk_run_id" --arg launch "$launch_mode"; then
    # log_warn is caller-provided (the mill and monitor define it; the startup
    # runner intentionally surfaces the failure through wavemill_lock_run).
    if declare -F log_warn >/dev/null 2>&1; then
      log_warn "save_task_state: failed to save $issue"
    fi
  fi
}

# Canonical task-state remover (HOK-2903). Before canonicalization three
# private copies had drifted: the parent mill's jq body only deleted the task
# (leaving the top-level .updated timestamp stale after a removal), while the
# monitor and startup-runner copies also stamped .updated; the startup-runner
# copy additionally skipped log_warn and propagated state_mutate's exit code
# (though all four of its call sites discarded it via `|| true`). Canonical
# semantics adopt the monitor's live behavior:
#   - Atomic state_mutate on $STATE_FILE.
#   - Always refresh the top-level .updated timestamp so observers and
#     dashboards see the state churn, whether or not the task existed.
#   - Idempotent when the task is absent: del(.tasks["missing"]) is a jq
#     no-op that succeeds and still refreshes .updated.
#   - On state_mutate failure, warn via log_warn when the caller defines it
#     (the mill and monitor do; common-sourced test harnesses may not) and
#     always return 0 so cleanup paths under set -e never abort.
# Deliberately untouched bookkeeping: .migrationReservations[$issue] is
# preserved — reservation numbers are intentionally sticky so they can be
# re-associated with retry worktrees; changing that is a lifecycle decision
# outside this helper's contract.
remove_task_state() {
  local issue="$1"
  if ! state_mutate "$STATE_FILE" \
     'del(.tasks[$issue]) | .updated = (now | todate)' \
     --arg issue "$issue"; then
    if declare -F log_warn >/dev/null 2>&1; then
      log_warn "remove_task_state: failed to remove $issue"
    fi
  fi
}

# ============================================================================
# CANONICAL PR STATE AND MERGE VALIDATION HELPERS (HOK-2904)
# ============================================================================
# Before canonicalization, the parent mill queried GitHub without a timeout and
# returned an empty string on failure, while the monitor bounded the state read
# with API_TIMEOUT but used the same implicit empty-string uncertainty sentinel.
# The canonical PR state vocabulary is explicit: MERGED, CLOSED, OPEN, UNKNOWN.
# UNKNOWN covers GitHub errors, API_TIMEOUT expiry, empty output, and unexpected
# state values. Callers compare against confirmed states, so unavailable GitHub
# data never reads as a successful merge.
pr_state() {
  local pr="$1"
  local state

  # HOK-3206: a state read by this pass's batched query is GitHub truth (a
  # MERGED/CLOSED row is terminal; an OPEN row is at most one pass old).
  if state="$(wavemill_pr_cache_lookup_pr "$pr" state)" && [[ -n "$state" ]]; then
    :
  elif ! state=$(_with_timeout "$API_TIMEOUT" gh pr view "$pr" --json state --jq .state 2>/dev/null); then
    printf 'UNKNOWN\n'
    return 0
  fi

  case "$state" in
    MERGED|CLOSED|OPEN)
      printf '%s\n' "$state"
      ;;
    *)
      printf 'UNKNOWN\n'
      ;;
  esac
}

# Check if PR is merged and ready for cleanup.
# Returns 0 only for a confirmed merge to BASE_BRANCH; every unreadable,
# unknown, open, closed-unmerged, or wrong-base state fails closed.
# Note: Once PR is merged, CI status is irrelevant for cleanup decisions.
validate_pr_merge() {
  local pr="$1"
  [[ -z "$pr" ]] && return 1

  local details cached_row
  if cached_row="$(wavemill_pr_cache_row_by_pr "$pr")"; then
    details="$(jq -c '{state, baseRefName}' <<<"$cached_row" 2>/dev/null || true)"
  fi
  if [[ -n "${details:-}" ]]; then
    :
  elif ! details=$(_with_timeout "$API_TIMEOUT" gh pr view "$pr" --json state,baseRefName 2>/dev/null); then
    if declare -F log_error >/dev/null 2>&1; then
      log_error "Failed to fetch PR #$pr details"
    fi
    return 1
  fi

  if [[ -z "$details" ]]; then
    if declare -F log_error >/dev/null 2>&1; then
      log_error "Failed to fetch PR #$pr details"
    fi
    return 1
  fi

  local state base_branch
  if ! state=$(printf '%s\n' "$details" | jq -r '.state' 2>/dev/null); then
    if declare -F log_warn >/dev/null 2>&1; then
      log_warn "Failed to parse PR #$pr state"
    fi
    return 1
  fi
  if ! base_branch=$(printf '%s\n' "$details" | jq -r '.baseRefName' 2>/dev/null); then
    if declare -F log_warn >/dev/null 2>&1; then
      log_warn "Failed to parse PR #$pr base branch"
    fi
    return 1
  fi

  # Check 1: Must be MERGED (not CLOSED or OPEN).
  if [[ "$state" != "MERGED" ]]; then
    if [[ -n "${SESSION:-}" ]] \
        && declare -F warn_once_per_session >/dev/null 2>&1 \
        && declare -F log >/dev/null 2>&1; then
      warn_once_per_session \
        "pr-merge-validation:$pr:$state" \
        "PR #$pr state is $state (not MERGED)"
    elif declare -F log_warn >/dev/null 2>&1; then
      log_warn "PR #$pr state is $state (not MERGED)"
    fi
    return 1
  fi

  # Check 2: Must be merged to correct base branch.
  if [[ "$base_branch" != "${BASE_BRANCH:-}" ]]; then
    if declare -F log_error >/dev/null 2>&1; then
      log_error "PR #$pr merged to wrong base: $base_branch (expected: ${BASE_BRANCH:-})"
    fi
    return 1
  fi

  # Once PR is merged, proceed with cleanup regardless of CI status.
  # The merge has already happened; CI validation is for pre-merge safety.
  return 0
}

# ============================================================================
# CANONICAL LINEAR STATE HELPERS (HOK-2901)
# ============================================================================
# Single wall-clock cap for Linear-facing helpers. The monitor already defined
# this knob (an API call that hangs blocks the monitor loop and the operator
# cannot type 'q' or select tasks); the mill previously had no equivalent and
# relied on the generic retry ladder. One default here means one knob controls
# Linear latency in every scope that sources this file.
API_TIMEOUT="${API_TIMEOUT:-30}"

# Warn through the caller scope's log_warn, falling back to startup_log (the
# startup runner has no log_warn). Silent when neither is defined.
_linear_write_warn() {
  if declare -F log_warn >/dev/null 2>&1; then
    log_warn "$*"
  elif declare -F startup_log >/dev/null 2>&1; then
    startup_log "WARN: $*"
  fi
}

# Resolve the Linear issue a task may write to (HOK-3115). Every Linear write
# helper below goes through this gate; callers pass the mill task ID
# (HOK-123 or HOK-123_c), never a pre-resolved Linear ID, so the challenger
# role cannot be lost on the way in.
#
# - Writer: prints the Linear issue ID and returns 0.
# - Challenger (`_c` suffix, or metadata challengeRole=challenger): prints
#   nothing and returns 1 silently. A challenger write is a no-op, not a
#   failure, so it must not produce a warning.
# - Invalid task ID or conflicting recorded linearIssueId: warns once and
#   returns 2 (fail closed; no Linear call).
linear_write_target() {
  local task_id="$1" linear_id rc=0
  if task_identity_is_linear_writer "$task_id"; then
    task_identity_linear_id "$task_id"
    return 0
  fi
  task_identity_is_challenger "$task_id" && return 1
  if ! task_identity_parse "$task_id" >/dev/null; then
    _linear_write_warn "Refusing Linear write for invalid task ID '$task_id'"
    return 2
  fi
  linear_id="$(task_identity_linear_id "$task_id" 2>/dev/null)" || rc=$?
  if (( rc != 0 )); then
    _linear_write_warn "Refusing Linear write for $task_id: recorded linearIssueId conflicts with its task ID"
    return 2
  fi
  # Primary-shaped ID whose metadata records challengeRole=challenger.
  return 1
}

# Canonical Linear state writer. Before canonicalization the mill copy went
# through the generic `retry` helper (up to MAX_RETRIES × RETRY_TIMEOUT plus
# backoff sleeps — roughly 90 s of blocking work with stderr discarded), while
# the monitor copy made a single API_TIMEOUT-bounded call and logged the exit
# code and last stderr line on failure. The canonical helper keeps the monitor
# semantics: one attempt, hard wall-clock cap, diagnostics retained. Queued
# retry for transient Linear write failures lives in linear-retry-drain, not
# here. HOK-3115 removed the startup runner's silent copy; this is the only
# definition.
#
# Contract:
# - $1 is the mill task ID; linear_write_target decides whether and where to
#   write. Challengers are a silent no-op.
# - Always non-fatal: returns 0 even when the tool fails (safe under set -e).
# - Respects DRY_RUN: logs the intended transition and skips the tool call.
# - Wall-clock: bounded by API_TIMEOUT (default 30 s) via the caller scope's
#   _with_timeout.
# - Diagnostics: on failure log_warn carries issue, target state, exit code,
#   and the last stderr line the tool produced.
linear_set_state() {
  # allow-settled-attempt: the definition, not a call site
  linear_set_state_checked "$@" || true
  return 0
}

# linear_set_state_checked <task_id> <state>
# linear_set_state with the outcome reported: 0 when the write landed (or is
# not owed: challenger / unwritable target / dry run), 1 when it failed. It
# also leaves LINEAR_LAST_WRITE_OK=1|0 for callers that go through
# linear_set_state (always status 0). The HOK-3373 Linear convergence records
# linearSyncedState only for a write that landed.
linear_set_state_checked() {
  local task_id="$1" state="$2" issue
  LINEAR_LAST_WRITE_OK=0
  issue="$(linear_write_target "$task_id")" || { LINEAR_LAST_WRITE_OK=1; return 0; }
  if [[ "${DRY_RUN:-false}" == "true" ]]; then
    declare -F log >/dev/null 2>&1 && log "[DRY-RUN] Would set $issue → $state"
    LINEAR_LAST_WRITE_OK=1
    return 0
  fi

  local stderr_file rc=0
  stderr_file=$(mktemp) || {
    _linear_write_warn "Failed to update Linear state for $issue to $state (mktemp failed)"
    return 1
  }

  _with_timeout "$API_TIMEOUT" wavemill_run_tool "set-issue-state.ts" "$issue" "$state" >/dev/null 2>"$stderr_file" || rc=$?
  if (( rc == 0 )); then
    rm -f "$stderr_file"
    LINEAR_LAST_WRITE_OK=1
    return 0
  fi

  if [[ -s "$stderr_file" ]]; then
    local err_line
    err_line=$(tail -n 1 "$stderr_file")
    _linear_write_warn "Failed to update Linear state for $issue to $state (exit $rc): $err_line"
  else
    _linear_write_warn "Failed to update Linear state for $issue to $state (exit $rc)"
  fi
  rm -f "$stderr_file"
  return 1
}

# ── Linear state as a render of the settled run (HOK-3373) ──────────────────
#
# Linear is derived from task state the way wm:ready / wm:blocked are
# (HOK-3181): linear_state_for_task renders the settled outcome (twin of
# linear-state-renderer.ts) and linearSyncedState records the last rendered
# state that landed. A settled row (or, after reap, its terminal history
# entry for a post-HOK-3373 run) whose rendered state differs from what was
# synced is written again on the next tick, so a crash between settlement and
# the Linear write converges with no operator touch and a delivered run stays
# Done. The mill's exit trap no longer writes Linear at all.

# linear_state_record_synced <issue> <state>
# Record that <state> landed for <issue>: on the live row (evidence field,
# never recreates a reaped row) or, after reap, on its terminal history entry.
linear_state_record_synced() {
  local issue="$1" state="$2"
  [[ -n "$issue" && -n "$state" && -n "${STATE_FILE:-}" && -f "$STATE_FILE" ]] || return 0
  state_mutate "$STATE_FILE" '
    if (.tasks[$i] | type) == "object" then .tasks[$i].linearSyncedState = $s
    elif (.terminalTaskHistory.tasks[$i] | type) == "object" then .terminalTaskHistory.tasks[$i].linearSyncedState = $s
    else . end' --arg i "$issue" --arg s "$state" >/dev/null 2>&1 || true
}

# linear_state_pending_syncs [state_file]
# Prints "<issue>\t<state>" for every settled run whose rendered Linear state
# has not landed: live rows (primary arms) and post-HOK-3373 terminal history
# entries (they carry runId) with no live row.
linear_state_pending_syncs() {
  local state_file="${1:-${STATE_FILE:-}}"
  [[ -n "$state_file" && -f "$state_file" ]] || return 0
  jq -r '
    def rendered($t): ($t.workflowOutcome // $t.lifecycle.workflowOutcome // "") as $o
      | if ($t.challengeRole // "") == "challenger" then ""
        elif $o == "merged" then "Done"
        elif $o == "closed" and ($t.status // "") == "completed-external" then "Done"
        else "" end;
    (.tasks // {}) as $tasks
    | ( [$tasks | to_entries[] | select((.value | type) == "object")
          | {k: .key, r: rendered(.value), s: (.value.linearSyncedState // "")}]
        + [(.terminalTaskHistory.tasks // {}) | to_entries[]
            | select((.value | type) == "object" and ((.value.runId // "") != ""))
            | select(.key as $k | ($tasks[$k] | type) != "object")
            | {k: .key, r: rendered(.value), s: (.value.linearSyncedState // "")}] )
    | .[] | select(.r != "" and .r != .s) | "\(.k)\t\(.r)"' "$state_file" 2>/dev/null || true
}

# linear_state_converge_tick [max_writes]
# Write the rendered state for up to <max_writes> (default 3) pending runs.
linear_state_converge_tick() {
  local max="${1:-${LINEAR_STATE_CONVERGE_MAX_WRITES:-3}}" written=0 line issue state
  [[ -n "${STATE_FILE:-}" && -f "$STATE_FILE" ]] || return 0
  [[ "${LINEAR_UPDATES:-true}" == "false" ]] && return 0
  while IFS= read -r line; do
    [[ -n "$line" ]] || continue
    (( written >= max )) && break
    issue="${line%%$'\t'*}"
    state="${line#*$'\t'}"
    if task_identity_is_challenger "$issue"; then
      continue
    fi
    # allow-settled-attempt: the HOK-3373 renderer's one write site
    if linear_set_state_checked "$issue" "$state"; then
      linear_state_record_synced "$issue" "$state"
      declare -F log >/dev/null 2>&1 && log "debug" "  ↳ $issue Linear converged to $state from its settled run"
    fi
    written=$((written + 1))
  done < <(linear_state_pending_syncs "$STATE_FILE")
  return 0
}

# Resolve a list of task IDs through linear_write_target and print the unique
# writable Linear IDs, one per line. Challengers and refused IDs are dropped.
_linear_write_targets() {
  local task_id linear_id
  local -A seen=()
  for task_id in "$@"; do
    [[ -n "$task_id" ]] || continue
    linear_id="$(linear_write_target "$task_id")" || continue
    [[ -n "${seen[$linear_id]:-}" ]] && continue
    seen["$linear_id"]=1
    printf '%s\n' "$linear_id"
  done
}

# Queue a transient batch failure for background retry (linear-retry-drain).
# $2 is a comma-separated task-ID list; it is gated like every other write.
linear_enqueue_retry() {
  local state="$1"
  local issues_csv="$2"
  local category="${3:-unknown}"
  local http="${4:-none}"
  local message="${5:-Queued from startup batch retry path}"
  local -a task_ids=() linear_ids=()
  [[ "${DRY_RUN:-false}" == "true" ]] && return 0
  [[ -z "$issues_csv" ]] && return 0
  IFS=',' read -r -a task_ids <<<"$issues_csv"
  mapfile -t linear_ids < <(_linear_write_targets "${task_ids[@]}")
  [[ "${#linear_ids[@]}" -eq 0 ]] && return 0
  issues_csv="$(IFS=','; printf '%s' "${linear_ids[*]}")"
  wavemill_run_tool "linear-retry-drain.ts" enqueue \
    --state "$state" \
    --issues "$issues_csv" \
    --category "$category" \
    --http "$http" \
    --message "$message" >/dev/null 2>&1 || true
}

# Set one Linear state on many tasks in a single set-issues-state.ts call.
# Per-issue failures are logged with their classification; retryable ones are
# queued via linear_enqueue_retry. Always returns 0.
linear_batch_set_state() {
  local state="$1"
  shift || true
  local -a issues=()
  local output exit_code=0 stderr_tmp stderr_output retryable_issues_csv retry_category retry_http retry_message
  [[ "${DRY_RUN:-false}" == "true" ]] && return 0
  mapfile -t issues < <(_linear_write_targets "$@")
  [[ "${#issues[@]}" -eq 0 ]] && return 0

  stderr_tmp="$(mktemp -t wavemill-linear-batch-stderr.XXXXXX)"
  output="$(wavemill_run_tool "set-issues-state.ts" --state "$state" "${issues[@]}" 2>"$stderr_tmp")" || exit_code=$?
  stderr_output="$(cat "$stderr_tmp" 2>/dev/null || true)"

  if jq -e '.failed | length > 0' >/dev/null 2>&1 <<<"$output"; then
    while IFS= read -r failure; do
      _linear_write_warn "Linear state update to '$state' failed for $failure"
    done < <(jq -r '.failed[] | "\(.issueId): \(.error) [category=\(.category // "unknown"), http=\((.httpStatus // "none") | tostring), retryable=\(.isRetryable // false)]"' <<<"$output")
    retryable_issues_csv="$(jq -r '[.failed[] | select(.isRetryable == true) | .issueId] | unique | join(",")' <<<"$output")"
    retry_category="$(jq -r '([.failed[] | select(.isRetryable == true) | .category] | first) // "unknown"' <<<"$output")"
    retry_http="$(jq -r '([.failed[] | select(.isRetryable == true) | .httpStatus] | map(select(. != null)) | first // "none") | tostring' <<<"$output")"
    retry_message="$(jq -r '([.failed[] | select(.isRetryable == true) | .error] | first) // "Queued from startup batch retry path"' <<<"$output")"
    linear_enqueue_retry "$state" "$retryable_issues_csv" "$retry_category" "$retry_http" "$retry_message"
  elif [[ "$exit_code" -ne 0 ]]; then
    _linear_write_warn "Batch Linear state update to '$state' failed for ${#issues[@]} issue(s) [category=unknown, http=none, retryable=false, details=${stderr_output:-none}]"
  fi
  rm -f "$stderr_tmp"
  return 0
}

# Canonical Linear completion check. Before canonicalization the mill copy
# asked get-issue-state.ts, which reports `completed` from Linear's
# completedAt/canceledAt timestamps, while the monitor copy asked
# get-issue.ts --json and matched the display name against a literal list
# (Done, Completed, Canceled) — silently misclassifying workspaces with
# renamed workflow states or non-US spellings such as "Cancelled". The
# canonical helper uses get-issue-state.ts.
#
# Uncertainty policy: any lookup failure (Linear error, network failure,
# API_TIMEOUT expiry, unexpected output) returns non-zero, i.e. "not
# completed". Callers gate destructive worktree cleanup on this answer and
# re-check on their next tick, so a transient outage delays cleanup instead of
# ever wiping an operator's work on a false positive.
linear_is_completed() {
  local issue="$1"
  local state
  state=$(_with_timeout "$API_TIMEOUT" wavemill_run_tool "get-issue-state.ts" "$issue" 2>/dev/null || echo "active")
  [[ "$state" == "completed" ]] && return 0
  return 1
}

cleanup_background_jobs_startup() {
  # Keep only jobs created by the current session; older or pre-session jobs
  # are stale once a new session starts.
  [[ -n "${SESSION:-}" ]] || return 0
  [[ -r "${STATE_FILE:-}" && -s "${STATE_FILE:-}" ]] || return 0
  state_mutate "$STATE_FILE" \
    '.jobs = ((.jobs // {}) | with_entries(select(.value.session? == $session)))' \
    --arg session "${SESSION:-}"
}

cleanup_background_jobs_shutdown() {
  # Drop completed+settled current-session jobs on exit so the next session
  # starts from a clean slate. Running or unsettled jobs are preserved so
  # detached background processes (eval, comparison) can still be reaped.
  [[ -n "${SESSION:-}" ]] || return 0
  [[ -r "${STATE_FILE:-}" && -s "${STATE_FILE:-}" ]] || return 0
  state_mutate "$STATE_FILE" \
    '.jobs = ((.jobs // {}) | with_entries(select(
      .value.session? != $session
      or .value.status? == "running"
      or (.value.settled? != true)
    )))' \
    --arg session "${SESSION:-}"
}

blocked_completion_artifact_path() {
  local feature_dir="$1"
  printf '%s\n' "$feature_dir/.coding-blocked-completion.json"
}

blocked_completion_default_summary() {
  printf 'coding done; verification blocked\n'
}

sanitize_blocked_completion_text() {
  local raw="${1-}"
  printf '%s' "$raw" \
    | tr '\r\n' '  ' \
    | LC_ALL=C tr -d '\000-\010\013\014\016-\037\177' \
    | sed -E 's/[[:space:]]+/ /g; s/^ //; s/ $//'
}

read_blocked_completion() {
  local feature_dir="$1"
  local artifact mtime summary reason summary_raw reason_raw
  local separator=$'\001'

  artifact="$(blocked_completion_artifact_path "$feature_dir")"
  [[ -f "$artifact" ]] || return 0

  mtime="$(wavemill_file_mtime "$artifact")"
  summary="$(blocked_completion_default_summary)"
  summary="$(sanitize_blocked_completion_text "$summary")"
  reason=""

  if [[ ! -s "$artifact" ]] || ! command -v jq >/dev/null 2>&1 || ! jq empty "$artifact" >/dev/null 2>&1; then
    printf '%s%s%s%s%s\n' "$summary" "$separator" "$reason" "$separator" "$mtime"
    return 0
  fi

  summary_raw="$(jq -r '.summary // empty' "$artifact" 2>/dev/null || true)"
  reason_raw="$(jq -r '.reason // empty' "$artifact" 2>/dev/null || true)"
  summary_raw="$(sanitize_blocked_completion_text "$summary_raw")"
  reason_raw="$(sanitize_blocked_completion_text "$reason_raw")"

  if [[ -z "$summary_raw" ]]; then
    printf '%s%s%s%s%s\n' "$summary" "$separator" "$reason_raw" "$separator" "$mtime"
    return 0
  fi

  printf '%s%s%s%s%s\n' "$summary_raw" "$separator" "$reason_raw" "$separator" "$mtime"
}

project_context_suggestion_set() {
  local size_bytes="$1"
  local threshold_bytes="$2"
  local mtime=""

  [[ -n "${STATE_FILE:-}" && -f "$STATE_FILE" ]] || return 1
  [[ -n "${REPO_DIR:-}" ]] || return 1

  local context_file="$REPO_DIR/.wavemill/project-context.md"
  local epoch
  epoch="$(wavemill_file_mtime "$context_file")"
  if (( epoch > 0 )); then
    if mtime=$(date -u -d "@$epoch" '+%Y-%m-%dT%H:%M:%SZ' 2>/dev/null); then
      :
    elif mtime=$(date -u -r "$epoch" '+%Y-%m-%dT%H:%M:%SZ' 2>/dev/null); then
      :
    else
      mtime=""
    fi
  else
    mtime=""
  fi

  state_mutate "$STATE_FILE" '
    .project_context_suggestion = {
      sizeBytes: ($sizeBytes | tonumber),
      thresholdBytes: ($thresholdBytes | tonumber),
      mtime: $mtime,
      suggestedAction: "wavemill context compact",
      recordedAt: (now | todateiso8601)
    }
  ' --arg sizeBytes "$size_bytes" --arg thresholdBytes "$threshold_bytes" --arg mtime "$mtime" >/dev/null
}

project_context_suggestion_clear() {
  [[ -n "${STATE_FILE:-}" && -f "$STATE_FILE" ]] || return 0
  state_mutate "$STATE_FILE" 'del(.project_context_suggestion)' >/dev/null
}

queue_add_task() {
  local issue_id="${1:-}" blocker_issue_id="${2:-}" blocker_pr_number="${3:-}" desired_base_branch="${4:-}" linear_issue_url="${5:-}"
  local slug="${6:-}" title="${7:-}"
  if [[ -z "$issue_id" || -z "$blocker_issue_id" || -z "$blocker_pr_number" || -z "$desired_base_branch" || -z "$linear_issue_url" ]]; then
    echo "Usage: queue_add_task <issue_id> <blocker_issue_id> <blocker_pr_number> <desired_base_branch> <linear_url> [slug] [title]" >&2
    return 1
  fi

  state_mutate "$STATE_FILE" \
    '.queued_tasks = ((.queued_tasks // []) | map(select(.issue_id != $issue_id))) + [{
      issue_id: $issue_id,
      blocker_issue_id: $blocker_issue_id,
      blocker_pr_number: (if $blocker_pr_number == "null" then null else ($blocker_pr_number | tonumber) end),
      desired_base_branch: $desired_base_branch,
      linear_issue_url: $linear_issue_url,
      slug: $slug,
      title: $title,
      queued_at: (now | todate)
    }]' \
    --arg issue_id "$issue_id" \
    --arg blocker_issue_id "$blocker_issue_id" \
    --arg blocker_pr_number "$blocker_pr_number" \
    --arg desired_base_branch "$desired_base_branch" \
    --arg linear_issue_url "$linear_issue_url" \
    --arg slug "$slug" \
    --arg title "$title"
}

queue_remove_task() {
  local issue_id="${1:-}"
  if [[ -z "$issue_id" ]]; then
    echo "Usage: queue_remove_task <issue_id>" >&2
    return 1
  fi

  state_mutate "$STATE_FILE" \
    '.queued_tasks = ((.queued_tasks // []) | map(select(.issue_id != $issue_id)))' \
    --arg issue_id "$issue_id"
}

find_queued_children_for_parent() {
  local parent_issue="${1:-}"
  if [[ -z "$parent_issue" ]]; then
    echo "Usage: find_queued_children_for_parent <parent_issue>" >&2
    return 1
  fi

  [[ -f "$STATE_FILE" ]] || {
    printf '[]\n'
    return 0
  }

  jq -c --arg parent_issue "$parent_issue" \
    '[.queued_tasks[]? | select(.blocker_issue_id == $parent_issue and ((.waiting_reason // "") == ""))]' \
    "$STATE_FILE"
}

resolve_parent_pr_branch() {
  local pr_number="${1:-}"
  if [[ -z "$pr_number" ]]; then
    echo "Usage: resolve_parent_pr_branch <pr_number>" >&2
    return 1
  fi

  local pr_json
  if ! pr_json=$(gh pr view "$pr_number" --json headRefName,url,number 2>&1); then
    printf '%s\n' "$pr_json" >&2
    return 1
  fi

  local branch url resolved_number
  branch=$(printf '%s' "$pr_json" | jq -r '.headRefName // ""' 2>/dev/null || echo "")
  url=$(printf '%s' "$pr_json" | jq -r '.url // ""' 2>/dev/null || echo "")
  resolved_number=$(printf '%s' "$pr_json" | jq -r '.number // empty' 2>/dev/null || echo "")
  if [[ -z "$branch" || "$branch" == "null" ]]; then
    echo "parent PR #$pr_number is missing headRefName" >&2
    return 1
  fi

  printf '%s|%s|%s\n' "$branch" "${resolved_number:-$pr_number}" "$url"
}

record_depends_on_metadata() {
  local child_issue="${1:-}" pr_number="${2:-}" pr_url="${3:-}" pr_branch="${4:-}" parent_issue="${5:-}"
  if [[ -z "$child_issue" || -z "$pr_number" || -z "$pr_url" || -z "$pr_branch" || -z "$parent_issue" ]]; then
    echo "Usage: record_depends_on_metadata <child_issue> <pr_number> <pr_url> <pr_branch> <parent_issue>" >&2
    return 1
  fi

  state_mutate "$STATE_FILE" \
    '.tasks[$issue] = ((.tasks[$issue] // {}) + {
      dependsOnPr: {
        number: ($pr_number | tonumber),
        url: $pr_url,
        branch: $pr_branch,
        parent_issue: $parent_issue
      }
    })' \
    --arg issue "$child_issue" \
    --arg pr_number "$pr_number" \
    --arg pr_url "$pr_url" \
    --arg pr_branch "$pr_branch" \
    --arg parent_issue "$parent_issue"
}

queue_mark_waiting() {
  local child_issue="${1:-}" reason="${2:-}"
  if [[ -z "$child_issue" || -z "$reason" ]]; then
    echo "Usage: queue_mark_waiting <child_issue> <reason>" >&2
    return 1
  fi

  state_mutate "$STATE_FILE" \
    '.queued_tasks = ((.queued_tasks // []) | map(if .issue_id == $issue then (.waiting_reason = $reason) else . end))' \
    --arg issue "$child_issue" \
    --arg reason "$reason"
}

wavemill_pane_repaint() {
  local content="${1-}" line frame_bytes="" current_lines=0

  # Count lines in the new frame so we can detect shrink vs grow.
  while IFS= read -r line || [[ -n "$line" ]]; do
    current_lines=$((current_lines + 1))
  done <<< "$content"

  local prev_lines="${WAVEMILL_PANE_REPAINT_LAST_LINES:-0}"

  # When the new frame is shorter than the previous one, stale rows would
  # remain visible below the new content even after ESC[J.  Pre-clear by
  # saving the cursor at the anchor (caller has already restored it there),
  # moving down through every row of the old frame with ESC[K, emitting
  # ESC[J to clear the rest, then restoring the cursor to the anchor so
  # the new content overwrites from the top.
  if (( prev_lines > current_lines )); then
    frame_bytes=$'\033[s'
    local _i
    for (( _i = 0; _i < prev_lines; _i++ )); do
      frame_bytes+=$'\033[K'
      (( _i < prev_lines - 1 )) && frame_bytes+=$'\n'
    done
    frame_bytes+=$'\033[J'
    frame_bytes+=$'\033[u'
  fi

  # Paint new content, clearing to EOL on each line.
  while IFS= read -r line || [[ -n "$line" ]]; do
    frame_bytes+="${line}"$'\033[K\n'
  done <<< "$content"
  frame_bytes+=$'\033[J'

  printf '%s' "$frame_bytes"
  WAVEMILL_PANE_REPAINT_LAST_LINES=$current_lines
}


# ============================================================================
# PANE MESSAGE DELIVERY (HOK-2765)
# ============================================================================
# Helper to send a message to a tmux pane and confirm it was submitted by the
# agent TUI, with retries. This avoids "fire-and-forget" sends that can
# leave messages stranded in the input buffer if the TUI is unresponsive.

WAVEMILL_PANE_MESSAGE_ATTEMPTS="${WAVEMILL_PANE_MESSAGE_ATTEMPTS:-3}"
WAVEMILL_PANE_MESSAGE_CONFIRM_WAIT="${WAVEMILL_PANE_MESSAGE_CONFIRM_WAIT:-3}"
WAVEMILL_PANE_MESSAGE_POLL="${WAVEMILL_PANE_MESSAGE_POLL:-0.3}"
WAVEMILL_PANE_MESSAGE_ENTER_DELAY="${WAVEMILL_PANE_MESSAGE_ENTER_DELAY:-0.3}"
WAVEMILL_PANE_MESSAGE_RETRY_DELAY="${WAVEMILL_PANE_MESSAGE_RETRY_DELAY:-1}"
WAVEMILL_PANE_MESSAGE_CAPTURE_LINES="${WAVEMILL_PANE_MESSAGE_CAPTURE_LINES:-60}"

# Captures the tail of a pane, joining wrapped lines so that long inputs
# that wrap in the TUI can still be detected on a single logical line.
# Args: <target-pane>
wavemill_pane_capture_tail() {
  local target="$1"
  local lines="${WAVEMILL_PANE_MESSAGE_CAPTURE_LINES:-60}"
  # -J joins wrapped lines. -S gives history from the bottom up.
  # -N prevents capturing output that has scrolled off screen.
  tmux capture-pane -p -J -t "$target" -S -"$lines" -N 2>/dev/null || true
}

# Produces a stable, whitespace-trimmed prefix of a message to use as a marker
# for detecting if the message is present in the pane's input buffer.
# Args: <message>
wavemill_pane_message_marker() {
  local message="$1"
  # Take the first 32 chars, strip leading/trailing whitespace.
  printf '%s' "${message:0:32}" | sed -E 's/^[[:space:]]+|[[:space:]]+$//g'
}

# Inspects a captured pane tail to determine the state of the input line.
# Args: <tail-text> <marker-text>
# Output: pending | submitted | cleared | unknown
wavemill_pane_tail_input_state() {
  local tail="$1" marker="$2"
  local last_prompt_line="" prompt_line_count=0 has_marker_elsewhere=false

  # Find the last input prompt line (❯, ›, >) in the tail.
  # The `case` statement is a portable, locale-safe way to match these specific
  # UTF-8 glyphs, avoiding `grep '[...]'` which can have surprising behavior
  # with multibyte characters under some locales (e.g., LC_ALL=C).
  while IFS= read -r line; do
    # Strip leading whitespace for prompt check
    local stripped_line
    stripped_line="${line#*"${line%%[![:space:]]*}"}"

    case "$stripped_line" in
      # Note: space after glyph is optional for some TUIs.
      "❯ "*|"❯"*|"› "*|"›"*|"> "*|">"*)
        last_prompt_line="$line"
        prompt_line_count=$((prompt_line_count + 1))
        ;;
      *)
        # If a line that is NOT the last prompt line contains the marker, it's an echo.
        if [[ "$last_prompt_line" != "" && "$line" == *"$marker"* ]]; then
          has_marker_elsewhere=true
        fi
        ;;
    esac
  done <<< "$tail"

  if [[ -z "$last_prompt_line" ]]; then
    # No prompt line found at all (e.g., TUI showing a modal dialog).
    if [[ "$tail" == *"$marker"* ]]; then
      # Marker is visible, but we can't determine if it is in an input box.
      # This can happen if the prompt line scrolled off the captured tail.
      # Treat as pending to be safe.
      printf 'pending\n'
    else
      printf 'unknown\n'
    fi
    return
  fi

  if [[ "$last_prompt_line" == *"$marker"* ]]; then
    # The last prompt line itself contains the marker text. It's pending.
    printf 'pending\n'
  elif [[ "$has_marker_elsewhere" == true || "$prompt_line_count" -gt 1 && "$tail" == *"$marker"* ]]; then
    # The last prompt is clear, but the marker exists elsewhere in the tail
    # (likely an echo of the submitted command). It's submitted.
    printf 'submitted\n'
  else
    # The last prompt line is clear, and the marker is not found elsewhere. Cleared.
    printf 'cleared\n'
  fi
}

# Checks if a wavemill status hook file confirms a recent submission.
# Args: <hook_file> <send_timestamp_epoch> <baseline_hook_state>
# Returns 0 if confirmed, 1 otherwise.
wavemill_pane_hook_confirms_submit() {
  local hook_file="$1" send_ts="$2" baseline_state="$3"
  local state event timestamp hook_ts

  [[ -f "$hook_file" ]] || return 1
  command -v jq >/dev/null 2>&1 || return 1

  # Read the latest hook state.
  local hook_json
  hook_json=$(jq -c . "$hook_file" 2>/dev/null) || return 1
  state=$(printf '%s' "$hook_json" | jq -r '.state // empty')
  event=$(printf '%s' "$hook_json" | jq -r '.event // empty')
  timestamp=$(printf '%s' "$hook_json" | jq -r '.timestamp // 0')
  hook_ts="${timestamp%.*}" # truncate fractional seconds

  # Confirm the hook event is fresh (happened at or after our send).
  (( hook_ts < send_ts )) && return 1

  # Signal 1: Explicit submission event from the TUI.
  if [[ "$event" == "UserPromptSubmit" ]]; then
    return 0
  fi

  # Signal 2: State transitioned from something else to 'working'. This covers
  # cases where a `PreToolUse` event might overwrite the `UserPromptSubmit` event
  # within our polling window.
  if [[ "$state" == "working" && "$baseline_state" != "working" ]]; then
    return 0
  fi

  return 1
}

# Send a message to a tmux pane and confirm its submission, with retries.
# Sets global variables with the outcome:
#   WAVEMILL_PANE_MESSAGE_LAST_STATUS: delivered|stranded|unconfirmed|unavailable
#   WAVEMILL_PANE_MESSAGE_LAST_SIGNAL: hook|pane|none
#   WAVEMILL_PANE_MESSAGE_LAST_ATTEMPTS: <number>
#   WAVEMILL_PANE_MESSAGE_LAST_DETAIL: <string>
#
# Args: <target-pane> <message> [issue_id] [session_name]
# Returns 0 on successful (confirmed) delivery, 1 otherwise.
wavemill_pane_send_message() {
  local target="$1" message="$2" issue="${3:-}" session="${4:-}"

  # Reset output globals
  WAVEMILL_PANE_MESSAGE_LAST_STATUS="unconfirmed"
  WAVEMILL_PANE_MESSAGE_LAST_SIGNAL="none"
  WAVEMILL_PANE_MESSAGE_LAST_ATTEMPTS=0
  WAVEMILL_PANE_MESSAGE_LAST_DETAIL=""

  # 1. Precondition: Check if pane exists and is alive.
  if ! tmux list-panes -t "$target" -F '#{pane_dead}' 2>/dev/null | grep -q '^0$'; then
    WAVEMILL_PANE_MESSAGE_LAST_STATUS="unavailable"
    WAVEMILL_PANE_MESSAGE_LAST_DETAIL="Pane $target not found or is dead."
    return 1
  fi

  local marker
  marker="$(wavemill_pane_message_marker "$message")"
  [[ -z "$marker" ]] && {
    WAVEMILL_PANE_MESSAGE_LAST_STATUS="unconfirmed"
    WAVEMILL_PANE_MESSAGE_LAST_DETAIL="Message is empty or whitespace-only; cannot track."
    return 1 # Cannot track an empty message
  }

  # 2. Baseline: Capture initial hook state if available.
  local hook_file="" baseline_hook_state="" baseline_hook_ts=0
  if [[ -n "$session" && -n "$issue" ]]; then
    hook_file="/tmp/wavemill-${session}-${issue}.hook"
    if [[ -f "$hook_file" ]] && command -v jq >/dev/null 2>&1; then
      local hook_json
      hook_json=$(jq -c . "$hook_file" 2>/dev/null || echo '{}')
      baseline_hook_state=$(printf '%s' "$hook_json" | jq -r '.state // empty')
      baseline_hook_ts=$(printf '%s' "$hook_json" | jq -r '.timestamp // 0' | sed 's/\..*//')
    fi
  fi

  local attempt last_pane_state="unknown" text_needs_sending=true
  for attempt in $(seq 1 "$WAVEMILL_PANE_MESSAGE_ATTEMPTS"); do
    WAVEMILL_PANE_MESSAGE_LAST_ATTEMPTS=$attempt
    local send_ts
    send_ts="$(date +%s)"

    # 3. Send keys. If the last attempt left the text in the input box,
    #    only send Enter this time. Otherwise, send the full literal text.
    if [[ "$text_needs_sending" == "true" ]]; then
      # The -l flag sends the message literally, avoiding shell interpretation.
      # A small delay between typing and Enter can help reliability in some TUIs.
      tmux send-keys -t "$target" -l -- "$message"
      sleep "$WAVEMILL_PANE_MESSAGE_ENTER_DELAY"
    fi
    tmux send-keys -t "$target" C-m

    # 4. Poll for confirmation.
    local poll_end_ts
    poll_end_ts=$(( $(date +%s) + WAVEMILL_PANE_MESSAGE_CONFIRM_WAIT ))
    while [[ $(date +%s) -lt "$poll_end_ts" ]]; do
      # a. Check hook first (most reliable signal for supported agents).
      if [[ -n "$hook_file" ]]; then
        if wavemill_pane_hook_confirms_submit "$hook_file" "$send_ts" "$baseline_hook_state"; then
          WAVEMILL_PANE_MESSAGE_LAST_STATUS="delivered"
          WAVEMILL_PANE_MESSAGE_LAST_SIGNAL="hook"
          WAVEMILL_PANE_MESSAGE_LAST_DETAIL="Confirmed by agent hook."
          return 0
        fi
      fi

      # b. Check pane content as a fallback.
      local tail
      tail="$(wavemill_pane_capture_tail "$target")"
      last_pane_state="$(wavemill_pane_tail_input_state "$tail" "$marker")"

      if [[ "$last_pane_state" == "submitted" || "$last_pane_state" == "cleared" ]]; then
        WAVEMILL_PANE_MESSAGE_LAST_STATUS="delivered"
        WAVEMILL_PANE_MESSAGE_LAST_SIGNAL="pane"
        WAVEMILL_PANE_MESSAGE_LAST_DETAIL="Confirmed by pane content analysis (state: $last_pane_state)."
        return 0
      fi

      sleep "$WAVEMILL_PANE_MESSAGE_POLL"
    done

    # 5. End of attempt: Decide whether to re-type or just press Enter next time.
    local tail
    tail="$(wavemill_pane_capture_tail "$target")"
    last_pane_state="$(wavemill_pane_tail_input_state "$tail" "$marker")"

    if [[ "$last_pane_state" == "pending" ]]; then
      # Text is sitting in the input box. Next attempt should just send Enter.
      text_needs_sending=false
      WAVEMILL_PANE_MESSAGE_LAST_STATUS="stranded"
      WAVEMILL_PANE_MESSAGE_LAST_DETAIL="Message text remained in the pane input line."
    else
      # Text is not in the input box. Maybe it was cleared, maybe it never arrived.
      # Re-send the full text on the next attempt to be safe.
      text_needs_sending=true
      WAVEMILL_PANE_MESSAGE_LAST_STATUS="unconfirmed"
      WAVEMILL_PANE_MESSAGE_LAST_DETAIL="Submission not confirmed by hook or pane content (last state: $last_pane_state)."
    fi

    # If not the last attempt, wait before retrying.
    if (( attempt < WAVEMILL_PANE_MESSAGE_ATTEMPTS )); then
      sleep "$WAVEMILL_PANE_MESSAGE_RETRY_DELAY"
    fi
  done

  # 6. Retries exhausted.
  return 1
}

# ============================================================================
# TRACE CORRELATION HELPERS (HOK-2259)
# ============================================================================

# Best-effort task lifecycle event stream written to features/<slug>/trace.jsonl.
# All functions are no-ops on error and never fail the calling workflow.

# Generate a trace ID: trc_<8-hex-unix-seconds>_<16-hex-random>
_trace_generate_id() {
  local ts rnd
  ts=$(printf '%08x' "$(date +%s)" 2>/dev/null || printf '%08x' 0)
  rnd=$(od -vAn -N8 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n' | head -c 16 || printf '%016x' 0)
  printf 'trc_%s_%s\n' "$ts" "$rnd"
}

# Get or create a stable trace ID for a task feature directory.
# Usage: trace_get_or_create <feature_dir> <issue_id> <slug>
# Output: the traceId on stdout
# Never fails — returns a transient ID if persistence is unavailable.
trace_get_or_create() {
  local feature_dir="$1" issue_id="$2" slug="$3"
  local ctx_file="$feature_dir/.trace-context.json"

  if [[ -f "$ctx_file" ]]; then
    local existing
    existing=$(jq -r '.traceId // empty' "$ctx_file" 2>/dev/null || true)
    if [[ -n "$existing" ]]; then
      printf '%s\n' "$existing"
      return 0
    fi
  fi

  local new_id
  new_id=$(_trace_generate_id)
  mkdir -p "$feature_dir" 2>/dev/null || true

  local tmp
  tmp=$(mktemp "$feature_dir/.tmp-trace-ctx-XXXXXX" 2>/dev/null) || tmp=""
  if [[ -n "$tmp" ]]; then
    jq -cn \
      --arg sv "1.0" \
      --arg tid "$new_id" \
      --arg iid "$issue_id" \
      --arg sl "$slug" \
      --arg createdAt "$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || echo '')" \
      '{schemaVersion:$sv,traceId:$tid,issueId:$iid,slug:$sl,createdAt:$createdAt}' > "$tmp" 2>/dev/null || true
    mv "$tmp" "$ctx_file" 2>/dev/null || rm -f "$tmp" 2>/dev/null || true
  fi

  printf '%s\n' "$new_id"
}

# Read the existing trace ID from a feature directory without creating one.
# Output: traceId or empty string if not found.
trace_read_id() {
  local feature_dir="$1"
  local ctx_file="$feature_dir/.trace-context.json"
  [[ -f "$ctx_file" ]] || return 0
  jq -r '.traceId // empty' "$ctx_file" 2>/dev/null || true
}

# Append a trace event to features/<slug>/trace.jsonl.
# Usage: trace_append_event <feature_dir> <trace_id> <issue_id> <slug> <phase> <event> [status] [model] [agent] [extra_json]
# Best-effort — never fails or prints errors.
trace_append_event() {
  local feature_dir="$1" trace_id="$2" issue_id="$3" slug="$4"
  local phase="$5" event="$6"
  local status="${7:-}" model="${8:-}" agent="${9:-}"
  local extra_json="${10:-}"

  [[ -n "$feature_dir" && -d "$feature_dir" && -n "$trace_id" ]] || return 0
  command -v jq >/dev/null 2>&1 || return 0

  local now
  now=$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || echo "")

  local base_line
  base_line=$(jq -cn \
    --arg sv "1.0" \
    --arg tid "$trace_id" \
    --arg iid "$issue_id" \
    --arg sl "$slug" \
    --arg ts "$now" \
    --arg ph "$phase" \
    --arg ev "$event" \
    --arg st "$status" \
    --arg mo "$model" \
    --arg ag "$agent" \
    '{schemaVersion:$sv,traceId:$tid,issueId:$iid,slug:$sl,timestamp:$ts,phase:$ph,event:$ev}
     | if $st != "" then .status=$st else . end
     | if $mo != "" then .model=$mo else . end
     | if $ag != "" then .agent=$ag else . end' 2>/dev/null) || return 0

  local line="$base_line"
  if [[ -n "$extra_json" ]]; then
    line=$(jq -n --argjson base "$base_line" --argjson extra "$extra_json" \
      '$base + $extra' 2>/dev/null) || line="$base_line"
  fi

  [[ -n "$line" ]] || return 0
  printf '%s\n' "$line" >> "$feature_dir/trace.jsonl" 2>/dev/null || true
}
