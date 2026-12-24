#!/usr/bin/env bash
# HOK-3172 acceptance: the condition reconciler clears each marker exactly when
# the condition that set it no longer holds, and never otherwise.
#
# One fixture per original incident:
#   HOK-3167  status=error survives a re-review
#   HOK-3168  same-head infra markers survive a substantive verdict
#   HOK-3171  GitHub head lag turns an observation into a permanent refusal
#   HOK-3165  review-infra exhaustion re-arms on a new head (not the same head)
# plus regressions found in review: UTC timestamp parsing on BSD date, the PR
# cache being an array, and exhausted sentinels without a SHA head.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

source "$REPO_DIR/shared/lib/wavemill-common.sh"
source "$REPO_DIR/shared/lib/bounded-retry.sh"
source "$REPO_DIR/shared/lib/transient-marker.sh"
source "$REPO_DIR/shared/lib/condition-reconciler.sh"

PASS=0
FAIL=0
pass() { echo "  PASS  $1"; PASS=$((PASS + 1)); }
fail() { echo "  FAIL  $1"; FAIL=$((FAIL + 1)); }
assert_eq() {
  local label="$1" expected="$2" actual="$3"
  if [[ "$expected" == "$actual" ]]; then pass "$label"; else fail "$label (expected '$expected', got '$actual')"; fi
}
exists() { [[ -e "$1" ]] && echo yes || echo no; }

# The real infra classifier, so the reconciler is held to its calling
# contract (it takes the feature dir, not the result file). Tests set
# INFRA_REVIEW=1 to make write_review produce an infra-failure artifact.
INFRA_REVIEW=0
for fn in review_gate_input_sha review_gate_decision_json review_gate_cache_field review_gate_has_final_evidence review_gate_missing_final_evidence review_gate_infra_failure; do
  eval "$(sed -n "/^${fn}() {/,/^}/p" "$REPO_DIR/shared/lib/wavemill-monitor.sh")"
  declare -F "$fn" >/dev/null || { echo "could not extract $fn" >&2; exit 1; }
done

ISSUE="HOK-9999"
SESSION="reconciler-test"
export MONITOR_PR_CACHE="$TMP_DIR/pr-cache.json"

# Fresh worktree (git repo with two commits) + state dir + state file.
new_fixture() {
  WT="$TMP_DIR/wt-$RANDOM$RANDOM"
  STATE_DIR="$WT/features/task"
  mkdir -p "$STATE_DIR"
  git -C "$WT" init -q
  git -C "$WT" -c user.email=t@t -c user.name=t commit -q --allow-empty -m one
  OLD_HEAD="$(git -C "$WT" rev-parse HEAD)"
  git -C "$WT" -c user.email=t@t -c user.name=t commit -q --allow-empty -m two
  HEAD_SHA="$(git -C "$WT" rev-parse HEAD)"
  STATE_FILE="$TMP_DIR/state-$RANDOM$RANDOM.json"
  jq -n --arg i "$ISSUE" '{tasks: {($i): {status: "active", phase: "ready", pr: "1591"}}}' > "$STATE_FILE"
  export STATE_FILE
  echo '[]' > "$MONITOR_PR_CACHE"
}
reconcile() { condition_reconcile_task "$ISSUE" "$WT" "$STATE_DIR"; }
write_review() { # status finishedAt — infra tool error when INFRA_REVIEW=1
  REVIEW_RUN_COUNTER=$(( ${REVIEW_RUN_COUNTER:-0} + 1 ))
  local tool_verdict=not_ready
  local artifacts='{type: "review", verdict: "not_ready", exitCode: 1, iterations: 1, blockerCount: 2}'
  if [[ "$INFRA_REVIEW" == "1" ]]; then
    artifacts='{type: "review", verdict: "error", exitCode: 1, iterations: 1, blockerCount: 0, reviewToolError: "claude exited 1"}'
    tool_verdict=error
  fi
  local attempt_ref
  attempt_ref="$(jq -cn --arg run "review-run-$REVIEW_RUN_COUNTER" '{task_id:"HOK-9999",run_id:$run}')"
  jq -n --arg s "$1" --arg f "$2" --arg run "review-run-$REVIEW_RUN_COUNTER" --arg head "$HEAD_SHA" --arg verdict "$tool_verdict" --argjson attempt "$attempt_ref" \
    "{stage: \"review\", status: \$s, startedAt: \"2026-10-06T21:00:00.123Z\", finishedAt: \$f,
      attemptRef:{task_id:\"HOK-9999\",run_id:\$run}, artifacts: ($artifacts + {reviewHeadSha:\$head,reviewIterations:[{source:\"tool\",headSha:\$head,attemptRef:\$attempt,iteration:1,recordedAt:\"2026-10-06T21:00:00Z\",verdict:\$verdict,findings:[]} + (if \$verdict == \"error\" then {reviewToolError:\"review tool failed\"} else {} end)]})}" > "$STATE_DIR/.review-result.json"
}
pr_cache() { # number headRefOid
  jq -n --argjson n "$1" --arg h "$2" '[{number: 42, headRefOid: "deadbeef"}, {number: $n, headRefOid: $h}]' > "$MONITOR_PR_CACHE"
}
set_task() { jq --arg i "$ISSUE" ".tasks[\$i] |= ($1)" "$STATE_FILE" > "$STATE_FILE.tmp" && mv "$STATE_FILE.tmp" "$STATE_FILE"; }

echo "=== HOK-3601: coding completion expires when its head moves ==="
new_fixture
jq -n --arg head "$HEAD_SHA" '{schemaVersion:1,stage:"coding",confidence:"high",commit:$head,condition:{head:$head,expiresOn:["head"]}}' > "$STATE_DIR/.coding-complete"
reconcile
assert_eq "same-head completion remains available" "yes" "$(exists "$STATE_DIR/.coding-complete")"
git -C "$WT" reset --hard -q "$OLD_HEAD"
reconcile
assert_eq "moved-head completion expires" "no" "$(exists "$STATE_DIR/.coding-complete")"
assert_eq "head expiry is audited" "1" "$(jq -s '[.[] | select(.marker == ".coding-complete" and .trigger == "head")] | length' "$STATE_DIR/.condition-reconcile.jsonl")"

echo "=== HOK-3167: re-review clears status=error ==="
new_fixture
set_task '.status = "error"'
reconcile
assert_eq "no operator event: status stays error" "error" "$(jq -r --arg i "$ISSUE" '.tasks[$i].status' "$STATE_FILE")"
assert_eq "no operator event: nothing logged" "no" "$(exists "$STATE_DIR/.condition-reconcile.jsonl")"
operator_event_record "$STATE_DIR" "re-review" "$ISSUE"
reconcile
assert_eq "re-review: status becomes active" "active" "$(jq -r --arg i "$ISSUE" '.tasks[$i].status' "$STATE_FILE")"
assert_eq "re-review: clear attributed to the command" "re-review" "$(jq -r --arg i "$ISSUE" '.tasks[$i].statusClearedBy.command' "$STATE_FILE")"
assert_eq "re-review: audit entry written once" "1" "$(grep -c 'status=error' "$STATE_DIR/.condition-reconcile.jsonl")"
reconcile
assert_eq "second tick: no repeat audit entry" "1" "$(grep -c 'status=error' "$STATE_DIR/.condition-reconcile.jsonl")"

echo "=== held cleanup verdict: one record, expired only by its condition ==="
# The real writer and reader. `held` answers "does the verdict still stand?"
# the way the monitor asks before it decides or logs again.
held() { cleanup_hold_current "$STATE_DIR" "$(git -C "$WT" rev-parse HEAD)" && echo yes || echo no; }
record_retain() { cleanup_hold_record "$STATE_DIR" "$ISSUE" "$(git -C "$WT" rev-parse HEAD)" "retain_dirty" "head,operator-event,deadline" 2>>"$TMP_DIR/hold.log"; }
warnings() { grep -c "cleanup held" "$TMP_DIR/hold.log" 2>/dev/null || true; }
log_warn() { echo "WARN: $*" >&2; }
export WAVEMILL_RETAINED_CHECK_INTERVAL_SECONDS=600

new_fixture; : > "$TMP_DIR/hold.log"
record_retain
record_retain
assert_eq "retain: announced once while it stands" "1" "$(warnings)"
for _ in 1 2 3 4 5; do reconcile; done
assert_eq "retain: unchanged condition keeps the verdict" "yes" "$(held)"
operator_event_record "$STATE_DIR" "re-review" "$ISSUE"
reconcile
assert_eq "retain: operator event expires the verdict" "no" "$(held)"
record_retain
assert_eq "retain: the re-decision is announced" "2" "$(warnings)"
reconcile
assert_eq "retain: the consumed operator event does not expire the new verdict" "yes" "$(held)"

echo "=== HOK-3591: exhausted review attention survives restored result ==="
new_fixture
jq -n '{stage:"review",status:"failed",startedAt:"terminal",finishedAt:"terminal",attemptRef:{run_id:"run-1"},artifacts:{type:"review",reviewHeadSha:"head-1",reviewIterations:[{source:"tool",headSha:"head-1",iteration:1,verdict:"error"}]}}' > "$STATE_DIR/.review-result.json"
marker_write "$STATE_DIR/.needs-attention" --kind ready-attention --head "$HEAD_SHA" \
  --reason "review recovery exhausted" --expires-on "head,operator-event,review-artifact" --review-artifact
reconcile
reconcile
assert_eq "same restored review identity keeps attention after repeated reconciliation" "yes" \
  "$(exists "$STATE_DIR/.needs-attention")"
jq '.finishedAt = "new-review" | .attemptRef.run_id = "run-2" | .artifacts.reviewIterations[0].verdict = "not_ready"' "$STATE_DIR/.review-result.json" > "$STATE_DIR/.review-result.next"
mv "$STATE_DIR/.review-result.next" "$STATE_DIR/.review-result.json"
reconcile
assert_eq "a genuinely new review result expires attention" "no" \
  "$(exists "$STATE_DIR/.needs-attention")"

echo "=== HOK-3517 05:13 replay: bookkeeping rewrite preserves the tool verdict identity ==="
new_fixture
INCIDENT_FIXTURE="$REPO_DIR/tests/fixtures/incident-replay/real/hok3604-alert-self-clear-0513/identity.json"
jq --arg head "$HEAD_SHA" '
  .before as $before
  | {
      stage: "review", status: "failed", startedAt: $before.startedAt, finishedAt: $before.finishedAt,
      attemptRef: {run_id: $before.runId, stage_attempt_id: "review-attempt-0513"},
      artifacts: {
        reviewHeadSha: $head,
        reviewIterations: [{source:"tool", headSha:$head, iteration:1, verdict:$before.verdict, findings:[]}]
      }
    }
' "$INCIDENT_FIXTURE" > "$STATE_DIR/.review-result.json"
REVIEW_ID_BEFORE=$(marker_artifact_identity "$STATE_DIR" review)
marker_write "$STATE_DIR/.needs-attention" --kind ready-attention --head "$HEAD_SHA" \
  --reason "review recovery exhausted" --state-dir "$STATE_DIR" \
  --expires-on "head,operator-event,review-artifact" --review-artifact
jq --arg finishedAt "2026-12-04T10:13:22Z" '.finishedAt = $finishedAt' \
  "$STATE_DIR/.review-result.json" > "$STATE_DIR/.review-result.next"
mv "$STATE_DIR/.review-result.next" "$STATE_DIR/.review-result.json"
REVIEW_ID_AFTER=$(marker_artifact_identity "$STATE_DIR" review)
assert_eq "review identity excludes the recovery finishedAt rewrite" "$REVIEW_ID_BEFORE" "$REVIEW_ID_AFTER"
reconcile
assert_eq "05:13 exhaustion marker survives bookkeeping rewrite" "yes" "$(exists "$STATE_DIR/.needs-attention")"
jq '.artifacts.reviewIterations[0].verdict = "not_ready"' "$STATE_DIR/.review-result.json" > "$STATE_DIR/.review-result.next"
mv "$STATE_DIR/.review-result.next" "$STATE_DIR/.review-result.json"
reconcile
assert_eq "a new tool verdict expires the exhaustion marker" "no" "$(exists "$STATE_DIR/.needs-attention")"

new_fixture
# A frozen clock: the deadline is exact, however slow the host is.
CLOCK=1800000000
mill_clock_now() { echo "$CLOCK"; }
record_retain
CLOCK=$(( CLOCK + 599 ))
reconcile
assert_eq "retain: before the recheck deadline the verdict stands" "yes" "$(held)"
CLOCK=$(( CLOCK + 1 ))
reconcile
assert_eq "retain: the recheck deadline expires the verdict" "no" "$(held)"
mill_clock_now() { date +%s; }

new_fixture
record_retain
git -C "$WT" -c user.email=t@t -c user.name=t commit -q --allow-empty -m changed-head
assert_eq "retain: a new head no longer matches the verdict" "no" "$(held)"
reconcile
assert_eq "retain: head change removes the marker" "no" "$(exists "$STATE_DIR/.cleanup-decision.json")"

new_fixture
cleanup_hold_record "$STATE_DIR" "$ISSUE" "$HEAD_SHA" "cleanup-decision-exhausted" "head,operator-event" 2>/dev/null
mill_clock_now() { echo $(( $(date +%s) + 86400 )); }
reconcile
assert_eq "exhausted: no deadline, time alone never re-arms it" "yes" "$(held)"
mill_clock_now() { date +%s; }
operator_event_record "$STATE_DIR" "re-review" "$ISSUE"
reconcile
assert_eq "exhausted: operator event expires the verdict" "no" "$(held)"

new_fixture
marker_write "$STATE_DIR/.cleanup-decision.json" --kind cleanup-decision --head "$HEAD_SHA" \
  --expires-on "head,operator-event,remote" --reason "cleanup decision role=primary" --detail-json '{"action":"reap"}'
assert_eq "a reap verdict is not a hold" "no" "$(held)"

echo "=== HOK-3538: a spent cleanup verdict is never consumed twice at one head ==="
new_fixture
source "$REPO_DIR/shared/lib/monitor-async-jobs.sh"
monitor_async_job_stat() { :; }
monitor_async_job_running() { return 1; }
monitor_async_job_launch() { echo launched >> "$TMP_DIR/decider.log"; }
verdict() { cleanup_decision_launch_job "$STATE_DIR" "$ISSUE" aborted-arm "$STATE_DIR" "$WT" || true; }
marker_write "$STATE_DIR/.cleanup-decision.json" --kind cleanup-decision --head "$HEAD_SHA" \
  --expires-on "head,operator-event,remote" --detail-json '{"action":"archive-and-reap"}'
reconcile
assert_eq "an unspent verdict survives the tick and is consumed" "archive-and-reap" "$(verdict)"
cleanup_decision_mark_spent "$STATE_DIR" "$ISSUE" "$HEAD_SHA" "remote_missing_local_head"
assert_eq "spent: not consumed even before the reconciler runs" "" "$(verdict)"
assert_eq "spent: a fresh decision is launched" "launched" "$(cat "$TMP_DIR/decider.log")"
assert_eq "spent: does not hold the task" "no" "$(held)"
reconcile
assert_eq "spent: the reconciler expires it at the same head" "no" "$(exists "$STATE_DIR/.cleanup-decision.json")"

echo "=== HOK-3168: substantive verdict supersedes same-head infra marker ==="
new_fixture
write_review completed "2026-10-06T21:10:00Z"
marker_write "$STATE_DIR/.needs-attention" --kind ready-attention --head "$HEAD_SHA" \
  --reason "Review infrastructure recovery is exhausted" --state-dir "$STATE_DIR" \
  --expires-on "head,operator-event,review-artifact-substantive" --review-artifact
reconcile
assert_eq "same review artifact: marker kept" "yes" "$(exists "$STATE_DIR/.needs-attention")"
write_review running "2026-10-06T21:30:00Z"
reconcile
assert_eq "review still running: marker kept" "yes" "$(exists "$STATE_DIR/.needs-attention")"
INFRA_REVIEW=1
write_review completed "2026-10-06T21:31:00Z"
assert_eq "infra tool iteration reports error" "error" "$(jq -r '.artifacts.reviewIterations[-1].verdict' "$STATE_DIR/.review-result.json")"
assert_eq "new infra tool verdict is classified as infrastructure" "true" "$(review_gate_decision_json "$STATE_DIR" | jq -r '.infraFailure')"
assert_eq "infra wrapper matches the shared gate" "yes" "$(review_gate_infra_failure "$STATE_DIR" && echo yes || echo no)"
reconcile
assert_eq "new review is another infra failure: marker kept" "yes" "$(exists "$STATE_DIR/.needs-attention")"
INFRA_REVIEW=0
write_review completed "2026-10-06T21:32:00Z"
assert_eq "tool iteration reports a substantive verdict" "not_ready" "$(jq -r '.artifacts.reviewIterations[-1].verdict' "$STATE_DIR/.review-result.json")"
assert_eq "substantive tool verdict is not infrastructure" "no" "$(review_gate_infra_failure "$STATE_DIR" && echo yes || echo no)"
reconcile
assert_eq "new substantive verdict at same head: marker cleared" "no" "$(exists "$STATE_DIR/.needs-attention")"

echo "=== review-artifact identity includes the stage attempt ==="
new_fixture
write_review completed "2026-10-06T21:40:00Z"
jq '.attemptRef = {task_id:"HOK-9999",run_id:"shared-run",stage_attempt_id:"review-attempt-1"}' \
  "$STATE_DIR/.review-result.json" > "$STATE_DIR/.review-result.next"
mv "$STATE_DIR/.review-result.next" "$STATE_DIR/.review-result.json"
marker_write "$STATE_DIR/.needs-attention" --kind ready-attention --head "$HEAD_SHA" \
  --reason "Review infrastructure recovery is exhausted" --state-dir "$STATE_DIR" \
  --expires-on "head,operator-event,review-artifact" --review-artifact
jq '.finishedAt = "2026-10-06T21:41:00Z" | .attemptRef.stage_attempt_id = "review-attempt-2"' \
  "$STATE_DIR/.review-result.json" > "$STATE_DIR/.review-result.next"
mv "$STATE_DIR/.review-result.next" "$STATE_DIR/.review-result.json"
reconcile
assert_eq "same run and verdict, new stage attempt expires the marker" "no" "$(exists "$STATE_DIR/.needs-attention")"

echo "=== HOK-3171: waiting on GitHub head lag ==="
new_fixture
marker_write "$STATE_DIR/.ready-waiting-on.json" --kind ready-waiting-on --head "$HEAD_SHA" \
  --state-dir "$STATE_DIR" --waiting-on "pr-head=$HEAD_SHA@1591" --expires-on "head,waiting-on"
pr_cache 1591 "$OLD_HEAD"
reconcile
assert_eq "PR head still lagging: wait kept" "yes" "$(exists "$STATE_DIR/.ready-waiting-on.json")"
pr_cache 1591 "$HEAD_SHA"
reconcile
assert_eq "PR head caught up (array cache): wait cleared" "no" "$(exists "$STATE_DIR/.ready-waiting-on.json")"

new_fixture
marker_write "$STATE_DIR/.needs-attention" --kind ready-attention --head "$HEAD_SHA" \
  --observed "prHeadRefOid=$OLD_HEAD" --expires-on "head,operator-event,remote" --state-dir "$STATE_DIR"
pr_cache 1591 "$OLD_HEAD"
reconcile
assert_eq "remote unchanged: refusal kept" "yes" "$(exists "$STATE_DIR/.needs-attention")"
pr_cache 1591 "$HEAD_SHA"
reconcile
assert_eq "remote moved (task .pr field): refusal cleared" "no" "$(exists "$STATE_DIR/.needs-attention")"

# HOK-3360: the .needs-attention-transient kind was removed; exercise the
# deadline trigger + UTC parsing through .ready-waiting-on.json, which still
# carries a deadline condition.
echo "=== deadline trigger (UTC parsing) ==="
new_fixture
marker_write "$STATE_DIR/.ready-waiting-on.json" --kind waiting-on --head "$HEAD_SHA" \
  --state-dir "$STATE_DIR" --expires-on "deadline" --recheck-after-seconds 3600
reconcile
assert_eq "deadline one hour away: kept (not shifted by local UTC offset)" "yes" "$(exists "$STATE_DIR/.ready-waiting-on.json")"
jq '.condition.recheckAfter = "2000-01-01T00:00:00Z"' "$STATE_DIR/.ready-waiting-on.json" > "$TMP_DIR/m" && mv "$TMP_DIR/m" "$STATE_DIR/.ready-waiting-on.json"
reconcile
assert_eq "deadline passed: cleared" "no" "$(exists "$STATE_DIR/.ready-waiting-on.json")"
marker_write "$STATE_DIR/.ready-waiting-on.json" --kind waiting-on --head "$HEAD_SHA" \
  --state-dir "$STATE_DIR" --expires-on "deadline" --recheck-after-seconds 3600
jq '.condition.recheckAfter = "not-a-time"' "$STATE_DIR/.ready-waiting-on.json" > "$TMP_DIR/m" && mv "$TMP_DIR/m" "$STATE_DIR/.ready-waiting-on.json"
reconcile
assert_eq "unparseable deadline: kept (fail closed)" "yes" "$(exists "$STATE_DIR/.ready-waiting-on.json")"
assert_eq "UTC parse of fractional timestamp" "1791321437" "$(_condition_iso_to_epoch 2026-10-06T21:17:17.793Z)"

echo "=== HOK-3165: review-infra exhaustion re-arms only on a new head ==="
new_fixture
bounded_retry_increment "$STATE_DIR" "review-infra-recovery" "${HEAD_SHA}:review-tool-error" >/dev/null
bounded_retry_mark_exhausted "$STATE_DIR" "review-infra-recovery" "exhausted after 2 attempt(s)"
reconcile
assert_eq "same head: exhaustion kept" "yes" "$(exists "$STATE_DIR/.retry-review-infra-recovery-exhausted")"
git -C "$WT" -c user.email=t@t -c user.name=t commit -q --allow-empty -m three
reconcile
assert_eq "new head: exhaustion cleared" "no" "$(exists "$STATE_DIR/.retry-review-infra-recovery-exhausted")"

new_fixture
bounded_retry_increment "$STATE_DIR" "review-infra-recovery" "${HEAD_SHA}:review-tool-error" >/dev/null
printf 'legacy sentinel\n' > "$STATE_DIR/.retry-review-infra-recovery-exhausted"
reconcile
assert_eq "legacy sentinel, same head (<sha>:<category> key): kept" "yes" "$(exists "$STATE_DIR/.retry-review-infra-recovery-exhausted")"

echo "=== HOK-3177: composite retry-identity head expires on a new head ==="
new_fixture
bounded_retry_mark_exhausted "$STATE_DIR" "review-infra-recovery" "exhausted after 2 attempt(s)" \
  --head "${HEAD_SHA}::native-review-timeout:/:::::::" --expires-on "head,operator-event,review-artifact-substantive"
reconcile
assert_eq "composite key, same head: exhaustion kept" "yes" "$(exists "$STATE_DIR/.retry-review-infra-recovery-exhausted")"
git -C "$WT" -c user.email=t@t -c user.name=t commit -q --allow-empty -m three
reconcile
assert_eq "composite key, new head: exhaustion cleared" "no" "$(exists "$STATE_DIR/.retry-review-infra-recovery-exhausted")"

echo "=== review-infra exhaustion expires on a substantive verdict at the same head ==="
# HOK-2804: the exhausted sentinel latched for an hour after a real review
# landed, because the reconciler passed the result file where the classifier
# expects the feature dir and every artifact read as an infra failure.
new_fixture
INFRA_REVIEW=1
write_review completed "2026-10-15T14:14:14Z"
bounded_retry_mark_exhausted "$STATE_DIR" "review-infra-recovery" "exhausted after 2 attempt(s)" \
  --head "${HEAD_SHA}:review-tool-error" --expires-on "head,operator-event,review-artifact-substantive" \
  --review-artifact
reconcile
assert_eq "same infra artifact: exhaustion kept" "yes" "$(exists "$STATE_DIR/.retry-review-infra-recovery-exhausted")"
INFRA_REVIEW=0
write_review completed "2026-10-15T14:16:28Z"
reconcile
assert_eq "substantive verdict at same head: exhaustion cleared" "no" "$(exists "$STATE_DIR/.retry-review-infra-recovery-exhausted")"

echo "=== terminal short-circuit without a SHA head ==="
new_fixture
bounded_retry_mark_exhausted "$STATE_DIR" "coding-launch-refused" "terminal: no launchable coder"
reconcile
assert_eq "no head key: terminal sentinel kept" "yes" "$(exists "$STATE_DIR/.retry-coding-launch-refused-exhausted")"
assert_eq "no placeholder head recorded" "" "$(jq -r '.condition.head // empty' "$STATE_DIR/.retry-coding-launch-refused-exhausted-condition.json")"
operator_event_record "$STATE_DIR" "advance" "$ISSUE"
reconcile
assert_eq "operator event: terminal sentinel cleared" "no" "$(exists "$STATE_DIR/.retry-coding-launch-refused-exhausted")"
assert_eq "two-argument mark_exhausted does not abort" "ok" "$(bounded_retry_mark_exhausted "$STATE_DIR" "two-arg" >/dev/null && echo ok)"

echo "=== HOK-3273: in-flight conflict resolver marker expires on its condition ==="
write_conflict_marker() { # launch-head observed-pr-head
  marker_write "$STATE_DIR/.conflict-remediation.json" --kind conflict-remediation --head "$1" \
    --observed "prHeadRefOid=$2" --expires-on "head,remote,operator-event" \
    --detail-json "$(jq -cn --arg h "$1" '{head: $h, base: "auto/integration", launchHead: $h, prNumber: 1591}')"
}
new_fixture
write_conflict_marker "$HEAD_SHA" "$HEAD_SHA"
pr_cache 1591 "$HEAD_SHA"
reconcile
assert_eq "resolver still at its launch head: marker kept" "yes" "$(exists "$STATE_DIR/.conflict-remediation.json")"
git -C "$WT" -c user.email=t@t -c user.name=t commit -q --allow-empty -m "Resolve merge conflicts"
reconcile
assert_eq "resolver pushed (head moved): marker cleared" "no" "$(exists "$STATE_DIR/.conflict-remediation.json")"

new_fixture
write_conflict_marker "$HEAD_SHA" "$HEAD_SHA"
pr_cache 1591 "$OLD_HEAD"
reconcile
assert_eq "PR head moved on GitHub (remote): marker cleared" "no" "$(exists "$STATE_DIR/.conflict-remediation.json")"

new_fixture
write_conflict_marker "$HEAD_SHA" "$HEAD_SHA"
pr_cache 1591 "$HEAD_SHA"
operator_event_record "$STATE_DIR" "re-review" "$ISSUE"
reconcile
assert_eq "operator event: marker cleared" "no" "$(exists "$STATE_DIR/.conflict-remediation.json")"

echo "=== HOK-3316: tend merge-attempt fact expires on the PR head or an operator event ==="
write_tend_fact() { # head base [writtenAt]
  jq -n --arg h "$1" --arg b "$2" --arg at "${3:-2026-10-22T17:12:29.000Z}" '{
    schemaVersion: 1, kind: "tend-attempt", headSha: $h, writtenAt: $at, reason: "tend-rebase-failed",
    detail: {phase: "rebase", prNumber: 1591, baseSha: $b, excerpt: "CONFLICT (content)", failureClass: "code-failure"},
    condition: {expiresOn: ["remote", "operator-event"], operatorEventSeq: 0,
                observed: {prHeadRefOid: $h, integrationBaseSha: $b}}}' > "$STATE_DIR/.tend-attempt-result.json"
}
new_fixture
write_tend_fact "$HEAD_SHA" "base-1"
pr_cache 1591 "$HEAD_SHA"
reconcile
assert_eq "fact at the live PR head: kept" "yes" "$(exists "$STATE_DIR/.tend-attempt-result.json")"
git -C "$WT" -c user.email=t@t -c user.name=t commit -q --allow-empty -m "local only"
reconcile
assert_eq "task worktree HEAD alone moving (tend pushed from scratch): kept" "yes" "$(exists "$STATE_DIR/.tend-attempt-result.json")"

new_fixture
write_tend_fact "$HEAD_SHA" "base-1"
pr_cache 1591 "$OLD_HEAD"
reconcile
assert_eq "PR head moved on GitHub (remote): fact cleared" "no" "$(exists "$STATE_DIR/.tend-attempt-result.json")"

new_fixture
write_tend_fact "$HEAD_SHA" "base-1"
pr_cache 1591 "$HEAD_SHA"
operator_event_record "$STATE_DIR" "advance" "$ISSUE"
reconcile
assert_eq "operator event: fact cleared" "no" "$(exists "$STATE_DIR/.tend-attempt-result.json")"

echo ""
echo "=== Totals ==="
echo "pass=$PASS fail=$FAIL"
exit "$FAIL"
