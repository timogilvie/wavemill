#!/usr/bin/env bash
# HOK-3306: the in-flight touch-set job writes a condition-keyed marker that
# the monitor hot pass reads to pass per-task file lists through the picker.
#
#   1. clean head: first call is pending + launches the job; next call reads
#      a sorted/deduped files list from the marker
#   2. a head that moves mid-run publishes no verdict (gate re-launches)
#   3. output without a files array from the tool is a job failure (no marker)
#   4. a stale marker for an older head reads as pending; relaunches at new head
#
# HOK-3533: the result is keyed on head *and* the origin-first base tip it was
# computed against:
#   5. a moved base at the same head reads as pending and relaunches
#   6. a legacy head-only marker is never consumed
#   7. a base that moves mid-run publishes no verdict
#   8. an unresolvable base is unavailable (status 2) and launches nothing
#
# HOK-3660: one touch set in every phase, also keyed on the declared scope:
#   9. a changed plan or packet at the same head and base relaunches, and the
#      set computed from the older scope is never served
#  10. an exhausted budget is unknown; a moved base gets a fresh budget
#  11. a scope that changes mid-run publishes no verdict
#  12. the real tool: zero commits + a declared file is a known set holding it

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HARNESS_DIR="$(mktemp -d)"
trap 'rm -rf "$HARNESS_DIR"' EXIT
source "$SCRIPT_DIR/fixtures/monitor-perf/async-harness.sh"

ISSUE="HOK-7101"
JOB_ID="in-flight-touch-set-$ISSUE"

GATE_RC=0
gate_files() {
  local out
  GATE_RC=0
  out="$(in_flight_touch_set_gate "$ISSUE" "$STATE" "$WT" "$HEAD_SHA" "${BASE_BRANCH_ARG:-integration}" 2>/dev/null)" || GATE_RC=$?
  printf '%s\n' "$out"
}
gate_rc() { gate_files >/dev/null; printf '%s\n' "$GATE_RC"; }

# The worktree is its own milled repo here, so `wavemill_base_compare_ref`
# sees the remote-tracking ref; the local `integration` branch is stale.
new_case() {
  harness_new_worktree
  REPO_DIR="$WT"
  git -C "$WT" update-ref refs/heads/integration "$OLD_HEAD"
  git -C "$WT" update-ref refs/remotes/origin/integration "$OLD_HEAD"
  BASE_SHA="$OLD_HEAD"
  STATE="$WT/features/task"
  mkdir -p "$STATE"
  : > "$HARNESS_LOG"
  rm -rf "$STATE_DIR/async-jobs"
  BASE_BRANCH_ARG=""
}

# Advance origin/integration (not the local branch) to a new commit.
move_origin_base() {
  BASE_SHA="$(git -C "$WT" commit-tree -p "$BASE_SHA" -m base-moved "$(git -C "$WT" rev-parse "$BASE_SHA^{tree}")")"
  git -C "$WT" update-ref refs/remotes/origin/integration "$BASE_SHA"
}
marker_field() { jq -r ".detail.$1 // empty" "$STATE/.in-flight-touch-set-result.json" 2>/dev/null; }
has_marker() { [[ -f "$STATE/.in-flight-touch-set-result.json" ]] && echo yes || echo no; }

echo "=== 1. clean head: pending, then returns files ==="
new_case
harness_tool_set compute-in-flight-touch-set.ts 0 '{"files":["shared/lib/a.ts","shared/lib/b.ts"]}'
gate_files > "$HARNESS_DIR/first.out"
first="$(cat "$HARNESS_DIR/first.out")"
assert_eq "first call returns empty while job runs" "[]" "$first"
assert_eq "pending is not a known set (status 1)" "1" "$GATE_RC"
harness_wait_job "$JOB_ID"
assert_eq "job registered" "1" "$(harness_count "launch_tracked_job kind=in-flight-touch-set id=$JOB_ID")"
assert_eq "tool spawned once" "1" "$(harness_count "tool compute-in-flight-touch-set.ts")"
assert_eq "marker keyed on head" "$HEAD_SHA" "$(marker_head "$STATE/.in-flight-touch-set-result.json")"
second="$(gate_files | jq -c '.' 2>/dev/null)"
assert_eq "second call returns the file list" '["shared/lib/a.ts","shared/lib/b.ts"]' "$second"
assert_eq "cached set is known (status 0)" "0" "$(gate_rc)"
assert_eq "tool pinned to the origin-first base tip" "1" "$(harness_count "--base-sha $BASE_SHA")"
assert_eq "marker records the base tip" "$BASE_SHA" "$(marker_field baseSha)"
assert_eq "no second tool spawn for the same head" "1" "$(harness_count "tool compute-in-flight-touch-set.ts")"

echo "=== 2. head moved mid-run publishes nothing ==="
new_case
harness_tool_set compute-in-flight-touch-set.ts 0 '{"files":["shared/lib/a.ts"]}'
printf '1\n' > "$HARNESS_DIR/tools/compute-in-flight-touch-set.ts.sleep"
gate_files >/dev/null
harness_commit "$WT" moved >/dev/null
harness_wait_job "$JOB_ID"
rm -f "$HARNESS_DIR/tools/compute-in-flight-touch-set.ts.sleep"
assert_eq "no verdict for an ambiguous head" "no" "$([[ -f "$STATE/.in-flight-touch-set-result.json" ]] && echo yes || echo no)"
assert_eq "discarded run is not a crash" "true" "$(jq -r '.ok' "$STATE_DIR/async-jobs/$JOB_ID/job-result.json")"

echo "=== 3. output without a files array is a job failure ==="
new_case
harness_tool_set compute-in-flight-touch-set.ts 0 '{"not":"an array"}'
gate_files >/dev/null
harness_wait_job "$JOB_ID"
assert_eq "no marker on bad output" "no" "$([[ -f "$STATE/.in-flight-touch-set-result.json" ]] && echo yes || echo no)"
assert_eq "job result records failure" "false" "$(jq -r '.ok' "$STATE_DIR/async-jobs/$JOB_ID/job-result.json")"

echo "=== 4. a stale marker for an older head reads as pending ==="
new_case
harness_tool_set compute-in-flight-touch-set.ts 0 '{"files":["shared/lib/a.ts"]}'
gate_files >/dev/null
harness_wait_job "$JOB_ID"
NEW_HEAD="$(harness_commit "$WT" new-commit)"
HEAD_SHA="$NEW_HEAD"
assert_eq "new head reads pending" "[]" "$(gate_files)"
harness_wait_job "$JOB_ID"
assert_eq "relaunched for the new head" "2" "$(harness_count "tool compute-in-flight-touch-set.ts")"
assert_eq "marker now keyed on new head" "$NEW_HEAD" "$(marker_head "$STATE/.in-flight-touch-set-result.json")"

echo "=== 5. a moved base at the same head relaunches ==="
new_case
harness_tool_set compute-in-flight-touch-set.ts 0 '{"files":["shared/lib/a.ts"]}'
gate_files >/dev/null
harness_wait_job "$JOB_ID"
assert_eq "known at the first base" "0" "$(gate_rc)"
move_origin_base
assert_eq "moved base reads pending" "1" "$(gate_rc)"
harness_wait_job "$JOB_ID"
assert_eq "relaunched for the moved base" "2" "$(harness_count "tool compute-in-flight-touch-set.ts")"
assert_eq "marker keyed on the moved base" "$BASE_SHA" "$(marker_field baseSha)"
assert_eq "known again at the moved base" "0" "$(gate_rc)"

echo "=== 6. a legacy head-only marker is never consumed ==="
new_case
harness_tool_set compute-in-flight-touch-set.ts 0 '{"files":["shared/lib/a.ts"]}'
marker_write "$STATE/.in-flight-touch-set-result.json" --kind in-flight-touch-set --head "$HEAD_SHA" \
  --expires-on "head,operator-event" --reason legacy \
  --detail-json '{"files":[".github/workflows/ci.yml"],"phase":"coding"}'
assert_eq "legacy marker reads pending" "1" "$(gate_rc)"
harness_wait_job "$JOB_ID"
assert_eq "legacy marker replaced" '["shared/lib/a.ts"]' "$(gate_files | jq -c '.')"

echo "=== 7. a base that moves mid-run publishes nothing ==="
new_case
harness_tool_set compute-in-flight-touch-set.ts 0 '{"files":["shared/lib/a.ts"]}'
printf '1\n' > "$HARNESS_DIR/tools/compute-in-flight-touch-set.ts.sleep"
gate_files >/dev/null
move_origin_base
harness_wait_job "$JOB_ID"
rm -f "$HARNESS_DIR/tools/compute-in-flight-touch-set.ts.sleep"
assert_eq "no verdict for an ambiguous base" "no" "$(has_marker)"
assert_eq "discarded run is not a crash" "true" "$(jq -r '.ok' "$STATE_DIR/async-jobs/$JOB_ID/job-result.json")"

echo "=== 8. an unresolvable base is unavailable ==="
new_case
harness_tool_set compute-in-flight-touch-set.ts 0 '{"files":["shared/lib/a.ts"]}'
BASE_BRANCH_ARG="no-such-branch"
assert_eq "unresolvable base is status 2" "2" "$(gate_rc)"
assert_eq "no job launched" "0" "$(harness_count "launch_tracked_job")"

echo "=== 9. a changed declared scope is never served the older set ==="
new_case
printf '## Files to Modify\n- old.ts\n' > "$STATE/plan.md"
harness_tool_set compute-in-flight-touch-set.ts 0 '{"files":["old.ts"],"declaredSource":"contract"}'
gate_files >/dev/null
harness_wait_job "$JOB_ID"
assert_eq "set known for the first plan" '["old.ts"]' "$(gate_files | jq -c '.')"
assert_eq "marker records where the scope came from" "contract" "$(marker_field declaredSource)"
first_key="$(marker_field cacheKey)"
printf '## Files to Modify\n- new.ts\n' > "$STATE/plan.md"
harness_tool_set compute-in-flight-touch-set.ts 0 '{"files":["new.ts"],"declaredSource":"contract"}'
gate_files > "$HARNESS_DIR/rescoped.out"
assert_eq "changed plan reads pending (status 1)" "1" "$GATE_RC"
assert_eq "older set is not served" "[]" "$(cat "$HARNESS_DIR/rescoped.out")"
harness_wait_job "$JOB_ID"
assert_eq "new scope replaces the older set" '["new.ts"]' "$(gate_files | jq -c '.')"
assert_eq "cache key moved with the scope" "yes" "$([[ "$(marker_field cacheKey)" != "$first_key" ]] && echo yes || echo no)"
printf '## Key Files\n- packet.ts\n' > "$STATE/task-packet-details.md"
assert_eq "changed packet reads pending" "1" "$(gate_rc)"
harness_wait_job "$JOB_ID"

echo "=== 9b. approval refreshes the declared scope without an edit ==="
harness_tool_set compute-in-flight-touch-set.ts 0 '{"files":["approved.ts"],"declaredSource":"contract"}'
printf '%s\n' '{"approvedAt":"2026-12-18T18:22:41Z","approver":"human"}' > "$STATE/.plan-packet-hash"
gate_files > "$HARNESS_DIR/approval.out"
assert_eq "approval refresh is pending" "1" "$GATE_RC"
assert_eq "pre-approval scope is not served" "[]" "$(cat "$HARNESS_DIR/approval.out")"
harness_wait_job "$JOB_ID"
assert_eq "approved scope replaces pre-approval scope" '["approved.ts"]' "$(gate_files | jq -c '.')"

echo "=== 10. exhausted budget is unknown; a moved base retries ==="
new_case
harness_tool_set compute-in-flight-touch-set.ts 0 '{"files":["shared/lib/a.ts"]}'
for _ in 1 2 3 4 5 6; do
  bounded_retry_increment "$STATE" "$IN_FLIGHT_TOUCH_SET_JOB_BUCKET" "${HEAD_SHA}:${IN_FLIGHT_TOUCH_SET_KEY_PREFIX}:${BASE_SHA}:$(in_flight_declared_scope_digest "$STATE")" >/dev/null
done
assert_eq "exhausted budget is status 2" "2" "$(gate_rc)"
assert_eq "exhausted budget launches nothing" "0" "$(harness_count "launch_tracked_job")"
move_origin_base
assert_eq "moved base is pending, not exhausted" "1" "$(gate_rc)"
harness_wait_job "$JOB_ID"
assert_eq "moved base launched a fresh job" "1" "$(harness_count "launch_tracked_job")"

echo "=== 11. a scope that changes mid-run publishes nothing ==="
new_case
harness_tool_set compute-in-flight-touch-set.ts 0 '{"files":["old.ts"]}'
printf '1\n' > "$HARNESS_DIR/tools/compute-in-flight-touch-set.ts.sleep"
gate_files >/dev/null
printf '## Files to Modify\n- new.ts\n' > "$STATE/plan.md"
harness_wait_job "$JOB_ID"
rm -f "$HARNESS_DIR/tools/compute-in-flight-touch-set.ts.sleep"
assert_eq "no verdict for an ambiguous scope" "no" "$(has_marker)"
assert_eq "discarded run is not a crash" "true" "$(jq -r '.ok' "$STATE_DIR/async-jobs/$JOB_ID/job-result.json")"

echo "=== 12. zero commits: the real tool returns the declared scope ==="
new_case
# The declared file must exist: a declared path that is not on disk is not in
# flight (HOK-3808). Committed on the base, so the task itself has no commits.
mkdir -p "$REPO_DIR/shared/lib"
: > "$REPO_DIR/shared/lib/foo.ts"
git -C "$REPO_DIR" add shared/lib/foo.ts
git -C "$REPO_DIR" -c user.name=test -c user.email=test@example.com commit -q -m 'base: declared file'
HEAD_SHA="$(git -C "$REPO_DIR" rev-parse HEAD)"
git -C "$REPO_DIR" update-ref refs/remotes/origin/integration "$HEAD_SHA"
printf 'features/*/\n' > "$REPO_DIR/.git/info/exclude"
# The tool accepts only a registered task worktree, not the milled checkout.
WT="$REPO_DIR-task"
git -C "$REPO_DIR" worktree add -q -b task "$WT" "$HEAD_SHA"
STATE="$WT/features/task"
mkdir -p "$STATE"
printf '## Files to Modify\n- `shared/lib/foo.ts`\n' > "$STATE/plan.md"
wavemill_run_tool() { (cd "$HARNESS_REPO_DIR" && node --experimental-strip-types --no-warnings "$@"); }
gate_files >/dev/null
harness_wait_job "$JOB_ID"
assert_eq "declared file is in flight before the first commit" '["shared/lib/foo.ts"]' "$(gate_files | jq -c '.')"
assert_eq "set is known (status 0)" "0" "$(gate_rc)"

harness_finish
