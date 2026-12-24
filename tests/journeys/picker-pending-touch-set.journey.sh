#!/usr/bin/env bash
# Protects against pending async output being appended twice by the picker,
# and a new job kind bypassing the real job tracker (2026-10-28 incident).
# HOK-3660: the cached touch set is the declared scope plus the branch's own
# diff, keyed on the base tip and declared scope it was computed against.
set -euo pipefail
source "$(dirname "$0")/harness.sh"
reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP picker-pending-touch-set journey: $reason"
  exit 0
fi

ISSUE="JRN-1"
JOURNEY_MAX_PARALLEL=2
journey_init picker-pending-touch-set
# A failed background refresh must not prevent the independent picker plan.
source "$JOURNEY_INSTALL_DIR/shared/lib/queue-health.sh"
queue_health_record_failure timeout plan_queue_failed 100 100 5 143 "" queue_plan_timeout "" "timeout" ""
fakes_linear_add_issue "$ISSUE" "Add journey output file" Todo
fakes_linear_add_issue JRN-2 "Leave a second task in the backlog" Todo
# HOK-3717: containers must never appear in the picker.
# [Epic] title marker → filtered by isLaunchableIssue.
fakes_linear_add_issue "JRN-E" "[Epic] Journey epic container" Todo
# workflow:decompose label → filtered by isLaunchableIssue.
fakes_linear_add_issue "JRN-DC" "Journey decompose issue" Todo
_tmp_lstate="$FAKE_LINEAR_STATE.tmp.$$"
jq '.issues["JRN-DC"].labels = ["workflow:decompose"]' "$FAKE_LINEAR_STATE" > "$_tmp_lstate" && mv "$_tmp_lstate" "$FAKE_LINEAR_STATE"
# A parent whose children are all done — launchable; offered by the picker.
fakes_linear_add_issue "JRN-P" "Parent all children done" Todo
# A task blocked only by an epic — launchable; offered with a container warning.
fakes_linear_add_issue "JRN-T" "Task blocked by epic" Todo
# Lower priority so they do not displace JRN-1 from position 1 in the picker.
jq '.issues["JRN-P"].priority = 4 | .issues["JRN-T"].priority = 4' "$FAKE_LINEAR_STATE" > "$_tmp_lstate" && mv "$_tmp_lstate" "$FAKE_LINEAR_STATE"
# Add a terminal child to JRN-P so the all-children-done case is real, not trivial.
jq '.issues["JRN-P"].children = [{"identifier":"JRN-PC1","state":"Done","completedAt":"2026-01-01T00:00:00Z"}]' "$FAKE_LINEAR_STATE" > "$_tmp_lstate" && mv "$_tmp_lstate" "$FAKE_LINEAR_STATE"
# Set up the blocking relation: JRN-E blocks JRN-T.  The epic must be dropped from
# JRN-T's dependsOn so the task is offered without it counting as a real blocker.
jq '.issues["JRN-T"].inverseRelations = [{"type":"blocks","issue":{"identifier":"JRN-E","title":"[Epic] Journey epic container","labels":[]}}]' "$FAKE_LINEAR_STATE" > "$_tmp_lstate" && mv "$_tmp_lstate" "$FAKE_LINEAR_STATE"
journey_write_monitor_env
workflow_decisions="$JOURNEY_TMP/workflow-decisions.jsonl"
# Fixture provenance: hand-authored HOK-3480 workflow-decision sidecar for
# this golden journey; it provides an independent picker override oracle.
node --import tsx --input-type=module - "$ISSUE" > "$workflow_decisions" <<'NODE'
import { WORKFLOW_CLASSIFIER_VERSION, workflowInputsHash } from './shared/lib/workflow-classifier.ts';
const issueId = process.argv[2];
const inputs = {
  issueId,
  title: 'Add journey output file',
  description: `Journey fixture issue ${issueId}`,
  project: '',
  parent: null,
  isEpic: false,
  openChildCount: 0,
  predictedTouchSet: null,
};
console.log(JSON.stringify({
  schemaVersion: 1,
  issueId,
  classifierVersion: WORKFLOW_CLASSIFIER_VERSION,
  inputsHash: workflowInputsHash(inputs),
  inputs,
  proposal: { workflow: 'direct', confidence: 0.9, reason: 'Known small change.' },
  provenance: { kind: 'model' },
}));
NODE
printf 'WAVEMILL_WORKFLOW_DECISIONS_FILE=%q\n' "$workflow_decisions" >> "$MONITOR_ENV"
journey_start_monitor
journey_set_tick_budget 60
journey_wait_until "$ISSUE" 5 "backlog offers task" journey_backlog_offers "$ISSUE"
# HOK-3717: epics and decompose containers must never reach the picker.
# Absence checks can run immediately — if the identifier were visible it would
# already be in monitor.out.
epic_absent() { ! journey_backlog_offers "JRN-E"; }
decompose_absent() { ! journey_backlog_offers "JRN-DC"; }
journey_assert "epic by title never offered" epic_absent
journey_assert "workflow:decompose issue never offered" decompose_absent
queue_outage_visible() { grep -q 'Queue planner degraded' "$(journey_dashboard_frame_path)" 2>/dev/null; }
journey_wait_until "$ISSUE" 5 "planner outage is visible on picker" queue_outage_visible
workflow_visible() { grep -q 'workflow: direct (90%)' "$(journey_dashboard_frame_path)" 2>/dev/null; }
journey_wait_until "$ISSUE" 5 "workflow proposal appears in picker" workflow_visible
journey_command "w"
workflow_override_recorded() { jq -e --arg issue "$ISSUE" 'select(.issueId == $issue) | .resolution.choice == "standard" and .resolution.originalProposal.workflow == "direct"' "$workflow_decisions" >/dev/null 2>&1; }
journey_wait_until "$ISSUE" 5 "workflow override is durable" workflow_override_recorded
journey_command "select 1"
# HOK-3717: JRN-P and JRN-T appear as numbered held entries in the "Held:
# shares files" section once JRN-1 is in-flight (its unknown touch set holds
# all peers conservatively).  journey_backlog_offers requires a numbered entry
# so we wait until after the launch rather than asserting at tick 1.
journey_wait_until "JRN-P" 5 "parent with done children is offered" journey_backlog_offers "JRN-P"
journey_wait_until "JRN-T" 5 "task blocked only by epic is offered" journey_backlog_offers "JRN-T"
phase_is() { [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
touch_set_tracked() {
  jq -e --arg id "in-flight-touch-set-$ISSUE" \
    '.jobs[$id] | .kind == "in-flight-touch-set"' "$STATE_FILE" >/dev/null 2>&1
}
touch_set_cached() {
  local fd
  fd="$(journey_feature_dir "$ISSUE")"
  jq -e '.detail.files | type == "array"' "$fd/.in-flight-touch-set-result.json" >/dev/null 2>&1
}
journey_wait_until "$ISSUE" 5 "task launched" phase_is planning
journey_assert "launch acceptance preserves Tim's workflow override" workflow_override_recorded
# The spare slot and backlog force the production picker to serialize the
# pending result while this task is active, rather than use slots-full UI.
journey_wait_until "$ISSUE" 8 "touch set job registered" touch_set_tracked
journey_wait_until "$ISSUE" 8 "touch set result cached" touch_set_cached
touch_set_keyed() {
  local fd
  fd="$(journey_feature_dir "$ISSUE")"
  jq -e '.detail.cacheKey | startswith("in-flight-v3:")' "$fd/.in-flight-touch-set-result.json" >/dev/null 2>&1
}
journey_wait_until "$ISSUE" 15 "touch set keyed on the base and declared scope" touch_set_keyed
journey_wait_until "$ISSUE" 15 "PR merged by tend" journey_pr_merged
journey_wait_until "$ISSUE" 8 "task reaped" journey_task_reaped "$ISSUE"
journey_assert_landed "$ISSUE"
journey_assert "backlog peer was not launched" test -z "$(journey_task_field JRN-2 phase)"
journey_assert "monitor survived picker refreshes" kill -0 "$JOURNEY_MONITOR_PID"
journey_finish
