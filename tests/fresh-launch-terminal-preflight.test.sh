#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
SOURCE_REPO_DIR="$REPO_DIR"
TMP_DIR="$(mktemp -d /tmp/wavemill-fresh-launch-preflight.XXXXXX)"
trap 'rm -rf "$TMP_DIR"' EXIT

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

extract_function() {
  local source_file="$1" function_name="$2"
  awk -v name="$function_name" '
    !capture && $0 ~ "^" name "\\(\\)[[:space:]]*\\{" {
      capture = 1
    }
    capture {
      print
      if ($0 == "}") exit
    }
  ' "$source_file"
}

FAKE_BIN="$TMP_DIR/bin"
GH_FIXTURES="$TMP_DIR/gh"
mkdir -p "$FAKE_BIN" "$GH_FIXTURES"
PATH="$FAKE_BIN:$PATH"
export PATH GH_FIXTURES

cat > "$FAKE_BIN/gh" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-}" == "pr" && "${2:-}" == "list" ]]; then
  head=""
  while [[ $# -gt 0 ]]; do
    if [[ "$1" == "--head" ]]; then
      head="${2:-}"
      break
    fi
    shift
  done
  key="${head//\//__}"
  if [[ -n "${GH_FAIL:-}" ]]; then
    exit "$GH_FAIL"
  fi
  if [[ -f "$GH_FIXTURES/$key.json" ]]; then
    cat "$GH_FIXTURES/$key.json"
  else
    printf '[]\n'
  fi
  exit 0
fi
exit 1
SH
chmod +x "$FAKE_BIN/gh"

STARTUP_FUNCS="$TMP_DIR/startup-functions.sh"
for fn in \
  startup_issue_state_from_task \
  startup_existing_attempt_for_issue \
  startup_stamp_fresh_plan_summary \
  startup_preflight_fresh_launch_plan
do
  extract_function "$SOURCE_REPO_DIR/shared/lib/wavemill-startup-runner.sh" "$fn" >> "$STARTUP_FUNCS"
done

# shellcheck source=../shared/lib/wavemill-common.sh
source "$SOURCE_REPO_DIR/shared/lib/wavemill-common.sh"
# shellcheck source=../shared/lib/startup-terminal-preflight.sh
source "$SOURCE_REPO_DIR/shared/lib/startup-terminal-preflight.sh"
# shellcheck source=/tmp/startup-functions.sh
source "$STARTUP_FUNCS"

SESSION="fresh-preflight"
STATE_FILE="$TMP_DIR/state.json"
STATE_DIR="$TMP_DIR/state"
WORKTREE_ROOT="$TMP_DIR/worktrees"
PLAN_FILE="$TMP_DIR/launch-plan.json"
BASE_BRANCH="auto/integration"
REPO_DIR="$TMP_DIR/repo"
API_TIMEOUT=2
WAVEMILL_RUN_EPOCH="epoch-fresh"
LOG_OUTPUT=""
export SESSION STATE_FILE STATE_DIR WORKTREE_ROOT PLAN_FILE BASE_BRANCH REPO_DIR API_TIMEOUT WAVEMILL_RUN_EPOCH
mkdir -p "$STATE_DIR" "$WORKTREE_ROOT" "$REPO_DIR"
git -C "$REPO_DIR" init -q

startup_log() { LOG_OUTPUT+="$*"$'\n'; }
log_warn() { LOG_OUTPUT+="WARN: $*"$'\n'; }
log() { :; }
wavemill_lock_run() { shift; "$@"; }

write_prs() {
  local branch="$1" json="$2"
  printf '%s\n' "$json" > "$GH_FIXTURES/${branch//\//__}.json"
}

write_issue_json() {
  local issue="$1" state="$2"
  jq -cn --arg state "$state" '{state:{name:$state}}' > "$TMP_DIR/${issue}.json"
}

task_json() {
  local issue="$1" slug="$2" title="$3" extra="${4-}"
  [[ -n "$extra" ]] || extra='{}'
  jq -cn \
    --arg issue "$issue" \
    --arg slug "$slug" \
    --arg title "$title" \
    --arg worktree "$WORKTREE_ROOT/$slug" \
    --arg issueFile "$TMP_DIR/${issue}.json" \
    --argjson extra "$extra" \
    '{
      issue: $issue,
      slug: $slug,
      title: $title,
      branch: ("task/" + $slug),
      worktreeDir: $worktree,
      linearIssueId: ($issue | sub("_c$"; "")),
      taskPacketFile: "/tmp/task.md",
      taskPacketDetailsFile: "/tmp/details.md",
      issueJsonFile: $issueFile,
      route: {planner:"gpt-5.6-terra", coder:"gpt-5.6-terra", reviewer:"gpt-5.6-terra"}
    } + $extra'
}

reset_state() {
  LOG_OUTPUT=""
  jq -cn '{session:"fresh-preflight",tasks:{}}' > "$STATE_FILE"
}

echo "=== Fresh Launch Terminal Preflight ==="

reset_state
write_prs "task/branch-only" '[{"number":9,"state":"MERGED","mergedAt":"2026-09-01T00:00:00Z","headRefName":"task/branch-only","headRefOid":"abc","baseRefName":"auto/integration","title":"old unrelated work","body":"","updatedAt":"2026-09-01T00:00:00Z"}]'
classification="$(wavemill_resolve_pr_attempt "HOK-3000" "task/branch-only" "$BASE_BRANCH" "" "HOK-3000-a1" "Backlog" "" "" | jq -r '.classification + ":" + .reason')"
check_eq "branch-only merged candidate is historical" "historical-merged:branch_only_match" "$classification"

reset_state
write_issue_json "HOK-2915" "Todo"
write_issue_json "HOK-2915_c" "Todo"
write_issue_json "HOK-2595" "Backlog"
write_issue_json "HOK-3003" "Todo"
write_issue_json "HOK-3004" "Todo"
write_prs "task/merged-primary" '[{"number":1306,"state":"MERGED","mergedAt":"2026-09-02T00:00:00Z","headRefName":"task/merged-primary","headRefOid":"a1","baseRefName":"auto/integration","title":"HOK-2915 merged work","body":"","updatedAt":"2026-09-02T00:00:00Z"}]'
write_prs "task/reopened" '[{"number":1043,"state":"CLOSED","mergedAt":null,"headRefName":"task/reopened","headRefOid":"b1","baseRefName":"auto/integration","title":"HOK-2595 old attempt","body":"","updatedAt":"2026-08-03T00:00:00Z"}]'

primary_extra='{"challenge":true,"challengePairId":"HOK-2915","challengeRole":"primary"}'
challenger_extra='{"challenge":true,"challengePairId":"HOK-2915","challengeRole":"challenger"}'
jq -cn \
  --argjson t1 "$(task_json HOK-2915 merged-primary "Merged primary" "$primary_extra")" \
  --argjson t2 "$(task_json HOK-2915_c merged-challenger "Merged challenger" "$challenger_extra")" \
  --argjson t3 "$(task_json HOK-2595 reopened "Reopened old PR")" \
  --argjson t4 "$(task_json HOK-3003 clean-a "Clean A")" \
  --argjson t5 "$(task_json HOK-3004 clean-b "Clean B")" \
  --arg stateFile "$STATE_FILE" \
  --arg stateDir "$STATE_DIR" \
  --arg worktreeRoot "$WORKTREE_ROOT" \
  '{
    session:"fresh-preflight",
    repoDir:"/tmp/repo",
    baseBranch:"auto/integration",
    worktreeRoot:$worktreeRoot,
    agentCmd:"codex",
    stateFile:$stateFile,
    stateDir:$stateDir,
    tasks: [$t1,$t2,$t3,$t4,$t5]
  }' > "$PLAN_FILE"

startup_preflight_fresh_launch_plan

check_eq "incident matrix leaves three launchable tasks" "3" "$(jq '.tasks | length' "$PLAN_FILE")"
check_eq "fresh preflight reports two skips" "2" "$(jq '.freshLaunchPreflight.skippedTaskCount' "$PLAN_FILE")"
check_eq "reopened task receives retry branch" "task/reopened-r2" "$(jq -r '.tasks[] | select(.issue=="HOK-2595") | .branch' "$PLAN_FILE")"
check_eq "reopened task receives retry slug" "reopened-r2" "$(jq -r '.tasks[] | select(.issue=="HOK-2595") | .slug' "$PLAN_FILE")"
check_eq "merged primary persisted terminal" "merged" "$(jq -r '.tasks["HOK-2915"].status' "$STATE_FILE")"
check_eq "merged challenger suppressed terminal" "merged" "$(jq -r '.tasks["HOK-2915_c"].status' "$STATE_FILE")"
if [[ -d "$WORKTREE_ROOT/merged-primary" ]]; then
  allocated_worktree="true"
else
  allocated_worktree="false"
fi
check_eq "terminal skip allocated no worktree" "false" "$allocated_worktree"

retry_task="$(jq -c '.tasks[] | select(.issue=="HOK-2595")' "$PLAN_FILE")"
save_task_state "HOK-2595" \
  "$(jq -r '.slug' <<<"$retry_task")" \
  "$(jq -r '.branch' <<<"$retry_task")" \
  "$(jq -r '.worktreeDir' <<<"$retry_task")" \
  "" "" "codex" "HOK-2595"
wavemill_persist_attempt_reconciliation "HOK-2595" \
  "$(jq -c '.attempt' <<<"$retry_task")" \
  "$(jq -c '.prReconciliation' <<<"$retry_task")" \
  "test"
check_eq "reopened launched state does not attach old PR" "" "$(jq -r '.tasks["HOK-2595"].pr // empty' "$STATE_FILE")"

find_fn="$TMP_DIR/find-pr.sh"
extract_function "$SOURCE_REPO_DIR/shared/lib/wavemill-monitor.sh" "resolve_monitor_branch_pr" > "$find_fn"
extract_function "$SOURCE_REPO_DIR/shared/lib/wavemill-monitor.sh" "find_pr_for_branch" >> "$find_fn"
# shellcheck source=/tmp/find-pr.sh
source "$find_fn"
read_state_value() {
  local default="$1"
  shift
  jq -r "$@" "$STATE_FILE" 2>/dev/null || printf '%s\n' "$default"
}

write_prs "task/reopened-r2" '[{"number":77,"state":"OPEN","mergedAt":null,"headRefName":"task/reopened-r2","headRefOid":"c1","baseRefName":"auto/integration","title":"unrelated title","body":"","updatedAt":"2026-09-08T00:00:00Z"}]'
check_eq "monitor does not bind branch-only open PR" "" "$(find_pr_for_branch "task/reopened-r2")"

write_prs "task/reopened-r2" '[{"number":78,"state":"OPEN","mergedAt":null,"headRefName":"task/reopened-r2","headRefOid":"c1","baseRefName":"auto/integration","title":"HOK-2595 current attempt","body":"","updatedAt":"2026-09-08T00:00:00Z"}]'
check_eq "monitor binds evidence-backed current open PR" "78" "$(find_pr_for_branch "task/reopened-r2")"

# HOK-3799: a decision survives the pass boundary only while its run, head
# and PR evidence still match. Seed a real checkout for the head observations.
retry_worktree="$(jq -r '.worktreeDir' <<<"$retry_task")"
mkdir -p "$retry_worktree"
git -C "$retry_worktree" init -q
git -C "$retry_worktree" -c user.name=Fixture -c user.email=fixture@example.test commit -qm initial --allow-empty
state_mutate "$STATE_FILE" '.tasks["HOK-2595"].runId = "HOK-2595:epoch-fresh:100"'
eval "$(declare -f wavemill_persist_attempt_reconciliation | sed '1s/^wavemill_persist_attempt_reconciliation/persist_attempt_reconciliation_real/')"
wavemill_persist_attempt_reconciliation() {
  printf 'write\n' >> "$TMP_DIR/reconciliation-writes"
  persist_attempt_reconciliation_real "$@"
}
reconciliation_writes() { grep -c '^write$' "$TMP_DIR/reconciliation-writes"; }
: > "$TMP_DIR/reconciliation-writes"
write_prs "task/reopened-r2" '[]'
find_pr_for_branch "task/reopened-r2" >/dev/null
state_mutate "$STATE_FILE" '
  .tasks["HOK-2595"] |= (
    .prReconciliation.checkedAt = "2000-01-01T00:00:00Z"
    | .lifecycle.prReconciliation.checkedAt = .prReconciliation.checkedAt
    | .lifecycle.lastAttemptReconciledAt = .prReconciliation.checkedAt
  )
'
check_eq "a later pass still finds no PR" "" "$(find_pr_for_branch "task/reopened-r2")"
check_eq "an unchanged decision keeps the original stored timestamp" "2000-01-01T00:00:00Z" \
  "$(jq -r '.tasks["HOK-2595"].lifecycle.lastAttemptReconciledAt' "$STATE_FILE")"
check_eq "unchanged empty reads across passes persist once" "1" "$(reconciliation_writes)"

git -C "$retry_worktree" -c user.name=Fixture -c user.email=fixture@example.test commit -qm new-head --allow-empty
find_pr_for_branch "task/reopened-r2" >/dev/null
check_eq "a moved worktree head persists a new empty decision" "2" "$(reconciliation_writes)"
check_eq "the new head is recorded even with no candidates" "$(git -C "$retry_worktree" rev-parse HEAD)" \
  "$(jq -r '.tasks["HOK-2595"].prReconciliation.worktreeHeadSha' "$STATE_FILE")"

state_mutate "$STATE_FILE" '.tasks["HOK-2595"].runId = "HOK-2595:epoch-fresh:101"'
find_pr_for_branch "task/reopened-r2" >/dev/null
check_eq "a replacement run persists a new decision at the same head" "3" "$(reconciliation_writes)"

state_mutate "$STATE_FILE" '.tasks["HOK-2595"] |= (
  .attempt.attemptId = "HOK-2595-a3" | .lifecycle.attempt = .attempt
)'
find_pr_for_branch "task/reopened-r2" >/dev/null
check_eq "a new lineage attempt persists a new decision in the same run" "4" "$(reconciliation_writes)"

write_prs "task/reopened-r2" '[{"number":78,"state":"OPEN","mergedAt":null,"headRefName":"task/reopened-r2","headRefOid":"c1","baseRefName":"auto/integration","title":"HOK-2595 current attempt","body":"","updatedAt":"2026-09-08T00:00:00Z"}]'
check_eq "a fresh read binds a PR published after an empty discovery" "78" "$(find_pr_for_branch "task/reopened-r2")"
check_eq "a later pass still returns the same open PR" "78" "$(find_pr_for_branch "task/reopened-r2")"
check_eq "the open PR decision is persisted only once" "5" "$(reconciliation_writes)"
check_eq "the persisted lineage decision names the new PR" "78" \
  "$(jq -r '.tasks["HOK-2595"].prReconciliation.selectedCandidate.number' "$STATE_FILE")"

# HOK-3110: a lineage-verified merged PR is discoverable when the caller opts
# in to current-merged classification (e.g. so the primary can bind a PR that
# tend merged before monitor first observed it). A branch-only historical
# merged PR must still be ignored regardless of classification opt-in.
write_prs "task/reopened-r2" '[{"number":91,"state":"MERGED","mergedAt":"2026-09-09T00:00:00Z","headRefName":"task/reopened-r2","headRefOid":"c1","baseRefName":"auto/integration","title":"unrelated old work","body":"","updatedAt":"2026-09-09T00:00:00Z"}]'
check_eq "monitor still ignores branch-only merged PR even when opting into current-merged" "" "$(find_pr_for_branch "task/reopened-r2" "current-merged")"
check_eq "monitor still ignores merged PR when caller only opts in to current-open" "" "$(find_pr_for_branch "task/reopened-r2")"

write_prs "task/reopened-r2" '[{"number":92,"state":"MERGED","mergedAt":"2026-09-09T00:00:00Z","headRefName":"task/reopened-r2","headRefOid":"c1","baseRefName":"auto/integration","title":"HOK-2595 current attempt","body":"","updatedAt":"2026-09-09T00:00:00Z"}]'
check_eq "monitor binds lineage-verified current-merged PR when opting in" "92" "$(find_pr_for_branch "task/reopened-r2" "current-merged")"
check_eq "monitor default (current-open only) still ignores lineage-verified merged PR" "" "$(find_pr_for_branch "task/reopened-r2")"
check_eq "monitor binds lineage-verified merged PR when caller opts in to open+merged" "92" "$(find_pr_for_branch "task/reopened-r2" "current-open current-merged")"
check_eq "a changed decision persists even without a change to the worktree head" "current-merged" \
  "$(jq -r '.tasks["HOK-2595"].prReconciliation.classification' "$STATE_FILE")"

echo ""
echo "--- Results: $PASS passed, $FAIL failed ---"
if (( FAIL > 0 )); then
  exit 1
fi
