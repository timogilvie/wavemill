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
queue_outage_visible() { grep -q 'Queue planner degraded' "$JOURNEY_TMP/logs/monitor.out" 2>/dev/null; }
journey_wait_until "$ISSUE" 5 "planner outage is visible on picker" queue_outage_visible
workflow_visible() { grep -q 'workflow: direct (90%)' "$JOURNEY_TMP/logs/monitor.out" 2>/dev/null; }
journey_wait_until "$ISSUE" 5 "workflow proposal appears in picker" workflow_visible
journey_command "w"
workflow_override_recorded() { jq -e --arg issue "$ISSUE" 'select(.issueId == $issue) | .resolution.choice == "standard" and .resolution.originalProposal.workflow == "direct"' "$workflow_decisions" >/dev/null 2>&1; }
journey_wait_until "$ISSUE" 5 "workflow override is durable" workflow_override_recorded
journey_command "select 1"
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
