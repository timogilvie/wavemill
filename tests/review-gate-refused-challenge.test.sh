#!/usr/bin/env bash
# Regression coverage for HOK-3154: a challenge arm whose Ready is refused by
# the review gate (pending-ready-recheck terminal cause) must not hold its green
# sibling at `challenge:pair-unresolved:no-comparison` forever (HOK-3147 gap).
#
# The monitor's pending-ready-recheck branch marks the bucket exhausted when a
# review verdict can never pass the readiness gate and (before HOK-3154) just
# set needs-user — nothing stamped challengeAborted, so the pair resolver never
# released the green sibling. The monitor now retires the refused arm when its
# sibling is green:
#   typed review failure with any non-contradictory identity → invalid_challenge:review-unattributed
#   identity drift                        → invalid_challenge:review-identity-mismatch
#   no evidence                           → invalid_challenge:review-unattributed
# and closes the arm's PR so tend releases the sibling.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
MONITOR_SCRIPT_FILE="$REPO_DIR_ROOT/shared/lib/wavemill-monitor.sh"

PASS=0
FAIL=0

pass() { echo "  PASS  $1"; PASS=$((PASS + 1)); }
fail() { echo "  FAIL  $1"; FAIL=$((FAIL + 1)); }

# Brace-depth-aware extraction so functions with nested braces survive intact.
extract_function() {
  local function_name="$1"
  awk -v name="$function_name" '
    function brace_delta(line, stripped, opens, closes) {
      stripped = line
      gsub(/"([^"\\]|\\.)*"/, "\"\"", stripped)
      gsub(/\047([^\047\\]|\\.)*\047/, "\047\047", stripped)
      opens = gsub(/\{/, "{", stripped)
      closes = gsub(/\}/, "}", stripped)
      return opens - closes
    }
    $0 ~ "^" name "\\(\\)[[:space:]]*\\{" {
      capture = 1
      depth = 0
    }
    capture {
      print
      depth += brace_delta($0)
      if (depth == 0) exit
    }
  ' "$MONITOR_SCRIPT_FILE"
}

# Real bounded-retry helpers (the exhausted-reason sentinel readers).
# shellcheck source=../shared/lib/bounded-retry.sh
source "$REPO_DIR_ROOT/shared/lib/bounded-retry.sh"
# HOK-3113: the extracted `challenge_abort_pair` resolves its peer key via
# `task_identity_challenger_key`; the task-identity invariant forbids an
# inline `_c` shim, so source the canonical bash twin.
# shellcheck source=../shared/lib/task-identity.sh
source "$REPO_DIR_ROOT/shared/lib/task-identity.sh"

for fn in \
  review_gate_refusal_is_terminal \
  review_gate_decide_disposition \
  review_refused_challenge_cause \
  review_refused_challenge_terminalize \
  _retired_challenge_arm_close_pr \
  ready_exhausted_challenge_sibling_green \
  arm_termination_record \
  challenge_abort_pair \
  _challenge_side_for_issue \
  native_terminal_failure_next_action \
  challenge_result_stage_for_launch \
  challenge_stage_for_launch_env \
  challenge_varied_stage_model \
  ready_state_dir \
  read_stage_status \
  stage_result_field \
  review_gate_input_sha review_gate_decision_json \
  review_gate_cache_field \
  review_gate_passes \
  review_gate_has_final_evidence \
  review_gate_missing_final_evidence \
  review_gate_infra_failure \
  review_result_failure_category \
  review_result_summary \
  stage_budget_exhausted_json \
; do
  extracted="$(extract_function "$fn")"
  if [[ -z "$extracted" ]]; then
    echo "Could not extract $fn() from $MONITOR_SCRIPT_FILE" >&2
    exit 1
  fi
  eval "$extracted"
done

TMP_ROOT="$(mktemp -d)"
trap 'rm -rf "$TMP_ROOT"' EXIT

STATE_FILE="$TMP_ROOT/state.json"
ATTENTION_FILE="$TMP_ROOT/attention.txt"
WARN_FILE="$TMP_ROOT/warn.txt"
STATUS_LOG="$TMP_ROOT/status.txt"
GH_LOG="$TMP_ROOT/gh.txt"
ARG_LOG="$TMP_ROOT/record-arm-termination.argv.txt"
WORKTREE_ROOT="$TMP_ROOT/worktrees"
REPO_DIR="$TMP_ROOT/repo"
TOOLS_DIR="$TMP_ROOT/install-tools"  # HOK-3100: wavemill_tool_path reads from TOOLS_DIR
export TOOLS_DIR
mkdir -p "$WORKTREE_ROOT" "$REPO_DIR" "$TOOLS_DIR"

# This test extracts isolated functions from the monitor without sourcing
# wavemill-common.sh, so provide the helper locally.
wavemill_tool_path() {
  printf '%s/%s\n' "${TOOLS_DIR:-$TMP_ROOT/install-tools}" "$1"
}
# HOK-3190: the extracted monitor function calls `wavemill_run_tool` to invoke
# record-arm-termination.ts (HOK-3358) and review-gate-remediation-cli.ts. The
# stub TS files this test writes have `#!/usr/bin/env node` + TypeScript, so
# route through `node --experimental-strip-types` like
# `failure_policy_next_action` below.
wavemill_run_tool() {
  local tool="$1"; shift
  local cli
  if [[ "$tool" == /* ]]; then
    cli="$tool"
  else
    cli="$(wavemill_tool_path "$tool")"
  fi
  node --experimental-strip-types --no-warnings "$cli" "$@"
}
# HOK-3176: next actions come from the failure policy; resolve it from the
# checkout, not the sandboxed TOOLS_DIR.
failure_policy_next_action() {
  node --experimental-strip-types --no-warnings "$SCRIPT_DIR/../tools/failure-policy-cli.ts" \
    --next-action-only "--failure-kind=${1:-}" 2>/dev/null
}

# Stub record-arm-termination.ts (HOK-3358): the real recorder stamps
# `challengeAborted = terminal_stage_failure:<kind>` on the state row and
# writes `.challenge-aborted.json`. This stub captures argv AND mutates the
# state the same way the real recorder would, so the shell test can assert
# both the bridge arguments (via the arg log) and the end state the recorder
# produces. The reliability/eval writes the real recorder does are out of
# scope here — they have their own unit tests.
cat > "$TOOLS_DIR/record-arm-termination.ts" <<'EOT'
#!/usr/bin/env node
import { writeFileSync, readFileSync, mkdirSync, renameSync } from 'node:fs';
const target = process.env.WAVEMILL_RECORD_ARM_FAILURE_LOG!;
const argv = process.argv.slice(2);
writeFileSync(target, argv.join(' ') + '\n', { flag: 'a' });
const flag = (name: string): string => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : '';
};
const issue = flag('issue');
const kind = flag('kind');
const stage = flag('stage');
const model = flag('model');
const detail = flag('detail');
const nextAction = flag('next-action');
const featureDir = flag('feature-dir');
const stateFile = flag('state-file');
if (!issue || !kind) process.exit(0);
const abortReason = `terminal_stage_failure:${kind}`;
if (stateFile) {
  try {
    const state = JSON.parse(readFileSync(stateFile, 'utf-8'));
    state.tasks = state.tasks || {};
    const task = state.tasks[issue];
    if (task) {
      task.challengeAborted = abortReason;
      if (detail) task.challengeAbortedDetail = detail;
      if (stage) task.challengeAbortedStage = stage;
      if (nextAction) task.challengeAbortedNextAction = nextAction;
    }
    writeFileSync(stateFile + '.tmp', JSON.stringify(state, null, 2));
    renameSync(stateFile + '.tmp', stateFile);
  } catch (e) {
    process.stderr.write(`stub state-write failed: ${(e as Error).message}\n`);
  }
}
if (featureDir) {
  try {
    mkdirSync(featureDir, { recursive: true });
    const artifact = {
      pairId: issue.replace(/_c$/, ''),
      role: issue.endsWith('_c') ? 'challenger' : 'primary',
      stage, model: model || '', reason: abortReason,
      abortedAt: new Date().toISOString(),
      detail: detail || '',
      actor: flag('actor'),
    };
    writeFileSync(`${featureDir}/.challenge-aborted.json`, JSON.stringify(artifact, null, 2));
  } catch {}
}
EOT

# Stub review-gate-remediation-cli.ts to decide disposition based on review result
cat > "$TOOLS_DIR/review-gate-remediation-cli.ts" <<'EOT'
#!/usr/bin/env node
import { readFileSync } from 'node:fs';
const args = process.argv.slice(2);
let stateDir = '';
let i = 0;
while (i < args.length) {
  if (args[i] === '--state-dir') {
    stateDir = args[++i];
  }
  i++;
}
if (!stateDir) {
  console.error('--state-dir required');
  process.exit(1);
}
const reviewResultPath = `${stateDir}/.review-result.json`;
const command = process.argv[2];
try {
  const data = JSON.parse(readFileSync(reviewResultPath, 'utf-8'));
  const artifacts = data.artifacts || {};
  const iterations = Array.isArray(artifacts.reviewIterations) ? artifacts.reviewIterations : [];
  const head = artifacts.reviewHeadSha;
  const toolIteration = iterations.filter((entry) => entry?.source === 'tool' && entry.headSha === head)
    .sort((a, b) => (b.iteration || 0) - (a.iteration || 0)).at(0);
  const failureCategory = toolIteration ? (toolIteration.failureCategory || '') : (artifacts.failureCategory || data.failureCategory || '');
  const verdict = toolIteration?.verdict || artifacts.verdict || data.verdict || '';

  // Infra categories are retryable
  const infraCategories = [
    'native-review-timeout',
    'native-review-malformed-response',
    'native-review-no-output'
  ];

  const infraFailure = infraCategories.includes(failureCategory)
    || (failureCategory === 'review-model-unlaunchable' && verdict !== 'not_ready')
    || verdict === 'error';
  if (command === 'decide-ready') {
    console.log(JSON.stringify({ infraFailure, hasFinalEvidence: Boolean(toolIteration), passes: verdict === 'ready', fixableBlockers: verdict === 'not_ready', verdict: verdict || null, failureCategory: failureCategory || null }));
  } else if (infraCategories.includes(failureCategory)) {
    console.log('retryable');
  } else if (failureCategory === 'review-model-unlaunchable' && verdict !== 'not_ready') {
    // HOK-3247: routed (non-challenge) reviewer that cannot run is retryable infra;
    // the challenge-pinned shape (verdict not_ready) is terminal
    console.log('retryable');
  } else if (verdict === 'ready' || verdict === '') {
    // ready or missing verdict → retryable
    console.log('retryable');
  } else if (verdict === 'error') {
    // Non-categorized error → retryable
    console.log('retryable');
  } else {
    // Any other refusing verdict (e.g., not_ready) is terminal
    console.log('terminal');
  }
} catch (e) {
  console.error(`Failed to read review result: ${e}`);
  process.exit(1);
}
EOT
PR_STATE="OPEN"
GH_CLOSE_RC=0
export WAVEMILL_RECORD_ARM_FAILURE_LOG="$ARG_LOG"

log() { shift; printf '%s\n' "$*" >> "$STATUS_LOG"; }
log_warn() { printf '%s\n' "$1" >> "$WARN_FILE"; }
log_error() { printf '%s\n' "$1" >> "$WARN_FILE"; }
set_window_attention_state() { printf '%s=%s\n' "$1" "$2" >> "$ATTENTION_FILE"; }
record_openrouter_credits_challenge_abort() { :; }
state_mutate() {
  local state_path="$1" filter="$2"
  shift 2
  jq "$@" "$filter" "$state_path" > "$state_path.tmp"
  mv "$state_path.tmp" "$state_path"
}
get_task_meta() {
  jq -r --arg issue "$1" --arg field "$2" '.tasks[$issue][$field] // empty' "$STATE_FILE"
}
read_state_value() {
  local default="$1"
  shift
  jq -r "$@" "$STATE_FILE" 2>/dev/null || printf '%s\n' "$default"
}
# Mirrors the TS writer: the rewrite drops the previous artifacts and keeps a
# minimal {stage,status,agent,model,notes} shell.
write_stage_result() {
  local feature_dir="$1" stage="$2" status="$3" agent="${4:-}" model="${5:-}" notes="${6:-}"
  mkdir -p "$feature_dir"
  jq -n --arg stage "$stage" --arg status "$status" --arg agent "$agent" --arg model "$model" --arg notes "$notes" \
    '{stage:$stage,status:$status,agent:$agent,model:$model,notes:$notes}' > "$feature_dir/.${stage}-result.json"
}
pr_state() { printf '%s\n' "$PR_STATE"; }
_with_timeout() { shift; "$@"; }
gh() {
  printf '%s\n' "$*" >> "$GH_LOG"
  if [[ "$1 $2" == "pr close" && "$GH_CLOSE_RC" == "0" ]]; then
    PR_STATE="CLOSED"
  fi
  return "$GH_CLOSE_RC"
}

# seed <refused_issue> <sibling_ready_status>: a challenge pair
#   HOK-3097   (primary,    PR 1563, reviewer gpt-5.6-terra)
#   HOK-3097_c (challenger, PR 1562, reviewer kimi-k2)
# The sibling has a worktree directory plus a .ready-result.json with the
# given status (empty → no result file).
seed() {
  local refused="$1" sibling_status="$2"
  local sibling key slug
  rm -f "$ATTENTION_FILE" "$WARN_FILE" "$STATUS_LOG" "$GH_LOG" "$ARG_LOG"
  rm -rf "$WORKTREE_ROOT"
  mkdir -p "$WORKTREE_ROOT"
  PR_STATE="OPEN"
  GH_CLOSE_RC=0

  jq -n '{tasks:{
      "HOK-3097":   {challengePairId:"HOK-3097", challengeRole:"primary",    challenge:true, slug:"obs", pr:1563, coderModel:"claude-opus-4-7", reviewerModel:"gpt-5.6-terra", challengeStage:"review", challengeVariedModel:"gpt-5.6-terra"},
      "HOK-3097_c": {challengePairId:"HOK-3097", challengeRole:"challenger", challenge:true, slug:"obs-challenger", pr:1562, coderModel:"claude-opus-4-7", reviewerModel:"kimi-k2", challengeStage:"review", challengeVariedModel:"kimi-k2"}
    }}' > "$STATE_FILE"

  for key in HOK-3097 HOK-3097_c; do
    slug="$(get_task_meta "$key" slug)"
    mkdir -p "$WORKTREE_ROOT/$slug/features/$slug"
  done

  if [[ "$refused" == "HOK-3097" ]]; then sibling="HOK-3097_c"; else sibling="HOK-3097"; fi
  slug="$(get_task_meta "$sibling" slug)"
  if [[ -n "$sibling_status" ]]; then
    jq -n --arg s "$sibling_status" '{stage:"ready",status:$s}' \
      > "$WORKTREE_ROOT/$slug/features/$slug/.ready-result.json"
  fi
}

state_dir_for() {
  local slug
  slug="$(get_task_meta "$1" slug)"
  printf '%s\n' "$WORKTREE_ROOT/$slug/features/$slug"
}

# write_review_result <dir> <artifacts-json> [top-level-json]
# No default top-level identity fields; each test controls them explicitly.
write_review_result() {
  local dir="$1" artifacts="$2" extras="${3:-{\}}"
  jq -n --argjson a "$artifacts" --argjson extras "$extras" \
    '({stage:"review",status:"completed",notes:"",failureReason:"review refused by gate",artifacts:$a}) * $extras' \
    > "$dir/.review-result.json"
}

run_terminalize() {
  local issue="$1" pr dir
  pr="$(get_task_meta "$issue" pr)"
  dir="$(state_dir_for "$issue")"
  rc=0
  review_refused_challenge_terminalize "$issue" "$pr" "$dir" "win-$issue" || rc=$?
}

close_count() {
  if [[ -f "$GH_LOG" ]]; then grep -c '^pr close' "$GH_LOG" || true; else echo 0; fi
}

# Review artifacts commonly reused across tests.
#
# HOK-3169: `native-review-malformed-response` is now an infra-recovery
# failure (reviewer protocol defect, not a substantive verdict), so it never
# reaches `review_refused_challenge_terminalize` in production. The resolver
# itself still has to handle the shape if it ever receives one (e.g. a
# future terminal-cause change), so the acceptance tests still seed it. The
# new infra classification is covered by the predicate test below.
MALFORMED_ARTIFACTS='{"type":"review","exitCode":1,"verdict":"not_ready","iterations":1,"blockerCount":1,"failureCategory":"native-review-malformed-response"}'
MALFORMED_INFRA_ARTIFACTS='{"type":"review","exitCode":1,"verdict":"error","iterations":1,"blockerCount":1,"failureCategory":"native-review-malformed-response","reviewToolError":"Native review returned malformed response"}'
NOT_READY_ARTIFACTS='{"type":"review","exitCode":1,"verdict":"not_ready","iterations":2,"blockerCount":2,"dismissedBlockers":[]}'
PASSING_ARTIFACTS='{"type":"review","exitCode":0,"verdict":"ready","iterations":1,"blockerCount":0,"dismissedBlockers":[]}'
INFRA_TIMEOUT_ARTIFACTS='{"type":"review","exitCode":1,"verdict":"error","iterations":1,"blockerCount":1,"failureCategory":"native-review-timeout","reviewToolError":"timeout"}'

# ── 1. Acceptance 1: malformed review, recorded=gpt-5.6-terra, assigned=kimi-k2
#       → invalid_challenge:review-identity-mismatch, no primary stamp ───────
seed "HOK-3097_c" "completed"
dir="$(state_dir_for HOK-3097_c)"
write_review_result "$dir" "$MALFORMED_ARTIFACTS" \
  '{"model":"gpt-5.6-terra","intendedModel":"gpt-5.6-terra"}'
bounded_retry_mark_exhausted "$dir" "pending-ready-recheck" \
  "Ready launch refused for PR #1562: review verdict does not pass the readiness gate (terminal until the review artifact changes)" || true
run_terminalize "HOK-3097_c"
if [[ "$rc" == "0" ]] \
  && [[ "$(get_task_meta HOK-3097_c challengeAborted)" == "terminal_stage_failure:review-identity-mismatch" ]] \
  && [[ "$(get_task_meta HOK-3097_c challengeAbortedStage)" == "review" ]] \
  && [[ "$(get_task_meta HOK-3097_c challengeAbortedDetail)" == *"Ready launch refused"*"failureCategory=native-review-malformed-response"* ]] \
  && [[ -z "$(get_task_meta HOK-3097 challengeAborted)" ]] \
  && [[ "$(jq -r '.challengePairAbortions["HOK-3097"].challenger.scope' "$STATE_FILE")" == "single" ]] \
  && [[ "$(jq -r '.reason' "$dir/.challenge-aborted.json")" == "terminal_stage_failure:review-identity-mismatch" ]] \
  && [[ "$(jq -r '.stage' "$dir/.challenge-aborted.json")" == "review" ]] \
  && [[ "$(close_count)" == "1" ]] \
  && grep -q '^pr close 1562 ' "$GH_LOG"; then
  pass "acceptance 1: malformed review with identity drift retires the challenger as identity-mismatch and closes its PR"
else
  fail "acceptance 1 wrong (rc=$rc aborted=$(get_task_meta HOK-3097_c challengeAborted) closes=$(close_count))"
fi
# Artifacts and identity fields are restored on the result file.
if [[ "$(jq -r '.artifacts.failureCategory' "$dir/.review-result.json")" == "native-review-malformed-response" ]] \
  && [[ "$(jq -r '.artifacts.challengeArmRetired.cause' "$dir/.review-result.json")" == "invalid_challenge:review-identity-mismatch" ]] \
  && [[ "$(jq -r '.failureReason' "$dir/.review-result.json")" == "review refused by gate" ]] \
  && [[ "$(jq -r '.intendedModel' "$dir/.review-result.json")" == "gpt-5.6-terra" ]] \
  && [[ "$(jq -r '.status' "$dir/.review-result.json")" == "failed" ]]; then
  pass "the review result keeps its artifacts and identity fields and records the retirement"
else
  fail "review-result restoration lost: $(cat "$dir/.review-result.json")"
fi
if grep -q 'retired (invalid_challenge:review-identity-mismatch)' "$WARN_FILE"; then
  pass "the retirement is logged once with its cause"
else
  fail "retirement warning missing"
fi
# HOK-3064 bridge (HOK-3358 recorder): record-arm-termination.ts gets
# --stage review and the typed --kind.
if [[ -f "$ARG_LOG" ]] \
  && grep -q -- '--stage review' "$ARG_LOG" \
  && grep -q -- '--kind review-identity-mismatch' "$ARG_LOG"; then
  pass "HOK-3064 bridge (acceptance 3): record-arm-termination gets --stage review and the typed kind"
else
  fail "record-arm-termination argv missing or wrong: $(cat "$ARG_LOG" 2>/dev/null || echo '<none>')"
fi

# ── 2. Proven reviewer identity remains unattributed until HOK-2891 ────────
seed "HOK-3097_c" "completed"
dir="$(state_dir_for HOK-3097_c)"
write_review_result "$dir" "$MALFORMED_ARTIFACTS" \
  '{"intendedModel":"kimi-k2","model":"kimi-k2","executedModel":"kimi-k2","executionEvidence":{"status":"consistent","source":"native-reviewer"},"modelAttributionEligible":true}'
run_terminalize "HOK-3097_c"
if [[ "$rc" == "0" ]] \
  && [[ "$(get_task_meta HOK-3097_c challengeAborted)" == "terminal_stage_failure:review-unattributed" ]] \
  && [[ "$(get_task_meta HOK-3097_c challengeAbortedStage)" == "review" ]] \
  && [[ "$(jq -r '.model' "$dir/.challenge-aborted.json")" == "kimi-k2" ]] \
  && [[ "$(jq -r '.stage' "$dir/.challenge-aborted.json")" == "review" ]]; then
  pass "proven reviewer identity on a malformed-response remains unattributed until HOK-2891 (model=kimi-k2)"
else
  fail "attributed forfeit wrong (aborted=$(get_task_meta HOK-3097_c challengeAborted) model=$(jq -r '.model' "$dir/.challenge-aborted.json"))"
fi
if grep -q -- '--model kimi-k2' "$ARG_LOG" \
  && grep -q -- '--kind review-unattributed' "$ARG_LOG"; then
  pass "selection-health records the reviewer (kimi-k2), not the coder"
else
  fail "record-arm-termination did not attribute the reviewer: $(cat "$ARG_LOG")"
fi

# ── 3. Acceptance 2 (symmetric): primary refused, challenger green ─────────
seed "HOK-3097" "completed"
dir="$(state_dir_for HOK-3097)"
write_review_result "$dir" "$MALFORMED_ARTIFACTS" \
  '{"intendedModel":"gpt-5.6-terra","model":"gpt-5.6-terra","executedModel":"gpt-5.6-terra","executionEvidence":{"status":"consistent"},"modelAttributionEligible":true}'
run_terminalize "HOK-3097"
if [[ "$rc" == "0" ]] \
  && [[ "$(get_task_meta HOK-3097 challengeAborted)" == "terminal_stage_failure:review-unattributed" ]] \
  && [[ "$(get_task_meta HOK-3097 challengeAbortedStage)" == "review" ]] \
  && [[ -z "$(get_task_meta HOK-3097_c challengeAborted)" ]] \
  && grep -q '^pr close 1563 ' "$GH_LOG"; then
  pass "acceptance 2: a refused primary is retired symmetrically when the challenger is green"
else
  fail "symmetric retirement wrong (rc=$rc aborted=$(get_task_meta HOK-3097 challengeAborted))"
fi

# ── 4. Missing evidence, no mismatch (no executedModel; recorded=assigned) ─
seed "HOK-3097_c" "completed"
dir="$(state_dir_for HOK-3097_c)"
write_review_result "$dir" "$MALFORMED_ARTIFACTS" \
  '{"intendedModel":"kimi-k2","model":"kimi-k2"}'
run_terminalize "HOK-3097_c"
if [[ "$rc" == "0" ]] \
  && [[ "$(get_task_meta HOK-3097_c challengeAborted)" == "terminal_stage_failure:review-unattributed" ]] \
  && [[ "$(jq -r '.model' "$dir/.challenge-aborted.json")" == "kimi-k2" ]]; then
  pass "missing execution evidence (no executedModel) with matching recorded/assigned retires as unattributed"
else
  fail "missing-evidence wrong (aborted=$(get_task_meta HOK-3097_c challengeAborted))"
fi

# ── 5. Genuine not_ready with 2 undismissed blockers + proven identity ────
seed "HOK-3097_c" "completed"
dir="$(state_dir_for HOK-3097_c)"
write_review_result "$dir" "$NOT_READY_ARTIFACTS" \
  '{"intendedModel":"kimi-k2","model":"kimi-k2","executedModel":"kimi-k2","executionEvidence":{"status":"consistent"},"modelAttributionEligible":true}'
run_terminalize "HOK-3097_c"
if [[ "$rc" == "0" ]] \
  && [[ "$(get_task_meta HOK-3097_c challengeAborted)" == "terminal_stage_failure:review-unattributed" ]]; then
  pass "a genuine not_ready with 2 undismissed blockers remains unattributed until HOK-2891"
else
  fail "review-not-ready attribution wrong (aborted=$(get_task_meta HOK-3097_c challengeAborted))"
fi

# ── 6. Attribution ineligible even with executedModel → unattributed ──────
# modelAttributionEligible=false blocks the forfeit even when all identities agree.
seed "HOK-3097_c" "completed"
dir="$(state_dir_for HOK-3097_c)"
write_review_result "$dir" "$MALFORMED_ARTIFACTS" \
  '{"intendedModel":"kimi-k2","model":"kimi-k2","executedModel":"kimi-k2","executionEvidence":{"status":"consistent"},"modelAttributionEligible":false,"modelAttributionIneligibleReason":"missing_evidence"}'
run_terminalize "HOK-3097_c"
if [[ "$rc" == "0" ]] \
  && [[ "$(get_task_meta HOK-3097_c challengeAborted)" == "terminal_stage_failure:review-unattributed" ]] \
  && [[ "$(jq -r '.modelAttributionIneligibleReason' "$dir/.review-result.json")" == "missing_evidence" ]]; then
  pass "modelAttributionEligible=false blocks the forfeit (unattributed) and preserves the ineligible reason"
else
  fail "attribution-ineligible wrong (aborted=$(get_task_meta HOK-3097_c challengeAborted))"
fi

# ── 7. executionEvidence.status==contradicted → identity-mismatch ─────────
seed "HOK-3097_c" "completed"
dir="$(state_dir_for HOK-3097_c)"
write_review_result "$dir" "$MALFORMED_ARTIFACTS" \
  '{"intendedModel":"kimi-k2","model":"kimi-k2","executedModel":"kimi-k2","executionEvidence":{"status":"contradicted","source":"native-reviewer"},"modelAttributionEligible":true}'
run_terminalize "HOK-3097_c"
if [[ "$rc" == "0" ]] \
  && [[ "$(get_task_meta HOK-3097_c challengeAborted)" == "terminal_stage_failure:review-identity-mismatch" ]]; then
  pass "executionEvidence.status==contradicted retires as identity-mismatch"
else
  fail "contradicted-evidence wrong (aborted=$(get_task_meta HOK-3097_c challengeAborted))"
fi

# ── 8. Sibling not green → legacy hold ─────────────────────────────────────
for sibling_status in failed running ""; do
  seed "HOK-3097_c" "$sibling_status"
  dir="$(state_dir_for HOK-3097_c)"
  write_review_result "$dir" "$MALFORMED_ARTIFACTS"
  run_terminalize "HOK-3097_c"
  if [[ "$rc" == "1" ]] \
    && [[ -z "$(get_task_meta HOK-3097_c challengeAborted)" ]] \
    && [[ ! -f "$dir/.challenge-aborted.json" ]] \
    && [[ "$(close_count)" == "0" ]]; then
    pass "sibling Ready '${sibling_status:-missing}' keeps the legacy hold"
  else
    fail "sibling '${sibling_status:-missing}' should hold (rc=$rc)"
  fi
done

# A sibling that is itself retired is not green either (never close both PRs).
seed "HOK-3097_c" "completed"
jq '.tasks["HOK-3097"].challengeAborted = "terminal_stage_failure:review-malformed-response"' "$STATE_FILE" > "$STATE_FILE.tmp" && mv "$STATE_FILE.tmp" "$STATE_FILE"
dir="$(state_dir_for HOK-3097_c)"
write_review_result "$dir" "$MALFORMED_ARTIFACTS"
run_terminalize "HOK-3097_c"
if [[ "$rc" == "1" ]] && [[ -z "$(get_task_meta HOK-3097_c challengeAborted)" ]] && [[ "$(close_count)" == "0" ]]; then
  pass "a retired sibling never releases the other arm"
else
  fail "retired-sibling hold wrong (rc=$rc)"
fi

# ── 9. Non-challenge task ──────────────────────────────────────────────────
seed "HOK-3097_c" "completed"
jq '.tasks["HOK-3097_c"].challenge = false' "$STATE_FILE" > "$STATE_FILE.tmp" && mv "$STATE_FILE.tmp" "$STATE_FILE"
dir="$(state_dir_for HOK-3097_c)"
run_terminalize "HOK-3097_c"
if [[ "$rc" == "1" ]] && [[ ! -f "$dir/.challenge-aborted.json" ]] && [[ "$(close_count)" == "0" ]]; then
  pass "a non-challenge task is never retired through the review-gate path"
else
  fail "non-challenge task touched (rc=$rc)"
fi

# ── 10. Idempotent: a failed close is retried; a closed PR is left alone ──
seed "HOK-3097_c" "completed"
dir="$(state_dir_for HOK-3097_c)"
write_review_result "$dir" "$MALFORMED_ARTIFACTS" \
  '{"intendedModel":"kimi-k2","model":"kimi-k2","executedModel":"kimi-k2","executionEvidence":{"status":"consistent"},"modelAttributionEligible":true}'
GH_CLOSE_RC=1
run_terminalize "HOK-3097_c"
first_rc="$rc"
first_aborted_at="$(jq -r '.abortedAt' "$dir/.challenge-aborted.json")"
GH_CLOSE_RC=0
: > "$WARN_FILE"
run_terminalize "HOK-3097_c"
second_rc="$rc"
run_terminalize "HOK-3097_c"
third_rc="$rc"
if [[ "$first_rc" == "0" && "$second_rc" == "0" && "$third_rc" == "0" ]] \
  && [[ "$(close_count)" == "2" ]] \
  && [[ "$PR_STATE" == "CLOSED" ]] \
  && [[ "$(jq -r '.abortedAt' "$dir/.challenge-aborted.json")" == "$first_aborted_at" ]] \
  && ! grep -q 'retired' "$WARN_FILE"; then
  pass "a failed close is retried next tick without re-stamping; a closed PR is left alone"
else
  fail "idempotency wrong (rcs=$first_rc/$second_rc/$third_rc closes=$(close_count) state=$PR_STATE)"
fi

# ── 11. An unrelated stamp (e.g. ready-exhausted) is never resumed here ───
seed "HOK-3097_c" "completed"
jq '.tasks["HOK-3097_c"].challengeAborted = "terminal_stage_failure:ready-exhausted" | .tasks["HOK-3097_c"].challengeAbortedStage = "ready"' \
  "$STATE_FILE" > "$STATE_FILE.tmp" && mv "$STATE_FILE.tmp" "$STATE_FILE"
dir="$(state_dir_for HOK-3097_c)"
write_review_result "$dir" "$MALFORMED_ARTIFACTS"
run_terminalize "HOK-3097_c"
if [[ "$rc" == "1" ]] && [[ "$(close_count)" == "0" ]]; then
  pass "an unrelated abort stamp keeps the hold and never closes the PR"
else
  fail "unrelated stamp handling wrong (rc=$rc closes=$(close_count))"
fi

# A review-gate stamp (stage=review) is resumed and only retries the PR close.
seed "HOK-3097_c" "completed"
jq '.tasks["HOK-3097_c"].challengeAborted = "invalid_challenge:review-identity-mismatch" | .tasks["HOK-3097_c"].challengeAbortedStage = "review"' \
  "$STATE_FILE" > "$STATE_FILE.tmp" && mv "$STATE_FILE.tmp" "$STATE_FILE"
dir="$(state_dir_for HOK-3097_c)"
rm -f "$dir/.challenge-aborted.json"
run_terminalize "HOK-3097_c"
if [[ "$rc" == "0" ]] \
  && [[ "$(close_count)" == "1" ]] \
  && [[ ! -f "$dir/.challenge-aborted.json" ]]; then
  pass "a review-gate stamp (stage=review) is resumed and only retries the PR close"
else
  fail "resume-only wrong (rc=$rc closes=$(close_count))"
fi

# A review-gate stamp with the wrong stage is NOT resumed (defense in depth).
seed "HOK-3097_c" "completed"
jq '.tasks["HOK-3097_c"].challengeAborted = "invalid_challenge:review-unattributed" | .tasks["HOK-3097_c"].challengeAbortedStage = "ready"' \
  "$STATE_FILE" > "$STATE_FILE.tmp" && mv "$STATE_FILE.tmp" "$STATE_FILE"
run_terminalize "HOK-3097_c"
if [[ "$rc" == "1" ]] && [[ "$(close_count)" == "0" ]]; then
  pass "a review-gate reason with a non-review stage is never resumed here"
else
  fail "wrong-stage resume wrong (rc=$rc closes=$(close_count))"
fi

# ── 12. review_gate_refusal_is_terminal predicate ──────────────────────────
# HOK-3169: `native-review-malformed-response` is now an infra category, so
# the predicate must return false for both the legacy `not_ready` shape (any
# surviving artifact from before the switch) and the new no-evidence shape
# (verdict:error + reviewToolError). The genuine `not_ready` terminal case
# is covered by the acceptance tests above.
pred_ok=true
seed "HOK-3097_c" "completed"
dir="$(state_dir_for HOK-3097_c)"
write_review_result "$dir" "$PASSING_ARTIFACTS"
if review_gate_refusal_is_terminal "$dir"; then pred_ok=false; echo "    expected false for passing review" >&2; fi
write_review_result "$dir" "$INFRA_TIMEOUT_ARTIFACTS"
if review_gate_refusal_is_terminal "$dir"; then pred_ok=false; echo "    expected false for infra timeout" >&2; fi
write_review_result "$dir" "$MALFORMED_ARTIFACTS"
if review_gate_refusal_is_terminal "$dir"; then pred_ok=false; echo "    expected false for malformed-response (HOK-3169 infra)" >&2; fi
write_review_result "$dir" "$MALFORMED_INFRA_ARTIFACTS"
if review_gate_refusal_is_terminal "$dir"; then pred_ok=false; echo "    expected false for malformed-response no-evidence shape (HOK-3169 infra)" >&2; fi
write_review_result "$dir" "$NOT_READY_ARTIFACTS"
if ! review_gate_refusal_is_terminal "$dir"; then pred_ok=false; echo "    expected true for genuine not_ready" >&2; fi
if [[ "$pred_ok" == "true" ]]; then
  pass "review_gate_refusal_is_terminal is false for passing / infra (including malformed-response per HOK-3169) and true for genuine not_ready"
else
  fail "review_gate_refusal_is_terminal predicate wrong"
fi

# ── 13. Wiring: pending-ready-recheck branch calls the helper 3× ──────────
# first-refusal, exhausted, exhausted-quiet.
wiring_count=$(grep -c 'review_refused_challenge_terminalize "\$ISSUE" "\$PR" "\$ready_state_dir_path" "\$WIN"' "$MONITOR_SCRIPT_FILE")
if [[ "$wiring_count" == "3" ]]; then
  pass "the first-refusal, exhausted and exhausted-quiet branches each call review_refused_challenge_terminalize"
else
  fail "pending-ready-recheck wiring missing (got $wiring_count call sites)"
fi

# ── 14. HOK-3247: review-model-unlaunchable is classified by shape ─────────
# Routed (non-challenge) reviewer → verdict error → retryable review infra.
# Challenge-pinned reviewer → verdict not_ready (review-runner re-shapes it) →
# terminal Ready refusal → retired as invalid_challenge:review-identity-mismatch,
# even when every recorded identity agrees (the analysis never ran on the pin).
UNLAUNCHABLE_ROUTED_ARTIFACTS='{"type":"review","exitCode":1,"verdict":"error","iterations":1,"blockerCount":0,"failureCategory":"review-model-unlaunchable","reviewToolError":"review-model-unlaunchable: model=gpt-5.6-terra reason=codex-chatgpt-ineligible"}'
UNLAUNCHABLE_ROUTED_NO_TOOL_ERROR='{"type":"review","exitCode":1,"verdict":"error","iterations":1,"blockerCount":0,"failureCategory":"review-model-unlaunchable"}'
UNLAUNCHABLE_PINNED_ARTIFACTS='{"type":"review","exitCode":1,"verdict":"not_ready","iterations":3,"blockerCount":1,"failureCategory":"review-model-unlaunchable","reviewHeadSha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","reviewIterations":[{"source":"tool","headSha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","iteration":3,"recordedAt":"2026-12-13T12:00:00Z","verdict":"not_ready","failureCategory":"review-model-unlaunchable","findings":[{"location":"src/a.ts:1","category":"logic","severity":"blocker","description":"tool blocker","disposition":"open"}]}]}'
unl_ok=true
seed "HOK-3097_c" "completed"
dir="$(state_dir_for HOK-3097_c)"
write_review_result "$dir" "$UNLAUNCHABLE_ROUTED_ARTIFACTS"
if ! review_gate_infra_failure "$dir"; then unl_ok=false; echo "    routed shape should be infra" >&2; fi
if review_gate_refusal_is_terminal "$dir"; then unl_ok=false; echo "    routed shape should not be terminal" >&2; fi
write_review_result "$dir" "$UNLAUNCHABLE_ROUTED_NO_TOOL_ERROR"
if ! review_gate_infra_failure "$dir"; then unl_ok=false; echo "    routed shape without reviewToolError should still be infra" >&2; fi
write_review_result "$dir" "$UNLAUNCHABLE_PINNED_ARTIFACTS"
if review_gate_infra_failure "$dir"; then unl_ok=false; echo "    challenge-pinned shape should not be infra" >&2; fi
if ! review_gate_refusal_is_terminal "$dir"; then unl_ok=false; echo "    challenge-pinned shape should be terminal" >&2; fi
if [[ "$unl_ok" == "true" ]]; then
  pass "review-model-unlaunchable: routed shape is retryable infra, challenge-pinned shape is a terminal gate refusal"
else
  fail "review-model-unlaunchable shape classification wrong"
fi

seed "HOK-3097_c" "completed"
dir="$(state_dir_for HOK-3097_c)"
write_review_result "$dir" "$UNLAUNCHABLE_PINNED_ARTIFACTS" \
  '{"model":"kimi-k2","intendedModel":"kimi-k2","executedModel":"kimi-k2","executionEvidence":{"status":"direct","source":"claude-session"}}'
cause_model="$(review_refused_challenge_cause "$dir" "HOK-3097_c")"
run_terminalize "HOK-3097_c"
if [[ "${cause_model%%$'\t'*}" == "invalid_challenge:review-identity-mismatch" ]] \
  && [[ "$rc" == "0" ]] \
  && [[ "$(get_task_meta HOK-3097_c challengeAborted)" == "terminal_stage_failure:review-identity-mismatch" ]] \
  && [[ "$(close_count)" == "1" ]]; then
  pass "a challenge-pinned unlaunchable reviewer retires the arm as invalid_challenge:review-identity-mismatch"
else
  fail "pinned unlaunchable retirement wrong (cause=$cause_model rc=$rc aborted=$(get_task_meta HOK-3097_c challengeAborted))"
fi

eval "$(extract_function review_infra_recovery_next_action)"
if [[ "$(review_infra_recovery_next_action review-model-unlaunchable)" == *"cannot run the review analysis"* ]]; then
  pass "review infra recovery names the unlaunchable reviewer in its next action"
else
  fail "review_infra_recovery_next_action has no review-model-unlaunchable guidance"
fi

echo ""
echo "Results: $PASS passed, $FAIL failed"
[[ "$FAIL" -eq 0 ]]
