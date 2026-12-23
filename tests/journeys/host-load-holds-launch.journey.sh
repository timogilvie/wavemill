#!/usr/bin/env bash
# Golden journey: a 5-minute load average above 2× the core count lowers
# EFFECTIVE_MAX_PARALLEL to 1; a second launch is held until the first task
# completes and the load drops; running tasks are never stopped (HOK-3405).
#
# Protects against: re-introducing a copy of _update_effective_max_parallel
# that ignores host load, or a regression where load enforcement stops a task
# that is already running.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP host-load-holds-launch journey: $reason"
  exit 0
fi

ISSUE1="JRN-50"
ISSUE2="JRN-51"

export FAKE_AGENT_SCRIPT_DIR
FAKE_AGENT_SCRIPT_DIR="$(cd "$(dirname "$0")/fixtures/happy-path/fake-agent" && pwd)"

JOURNEY_MAX_PARALLEL=2
journey_init host-load-holds-launch

# Deterministic core count (8 cores → threshold = 2×8 = 16).
export WAVEMILL_HOST_CORES_OVERRIDE=8

# Load file: written here (JOURNEY_TMP is now set), injected via
# journey_write_monitor_env (harness.sh checks WAVEMILL_HOST_LOAD_5M_FILE).
LOAD_FILE="$JOURNEY_TMP/host-load.txt"
export WAVEMILL_HOST_LOAD_5M_FILE="$LOAD_FILE"
printf '20.0\n' > "$LOAD_FILE"  # 20 > 16 → EFFECTIVE_MAX_PARALLEL = 1

# Generate workflow decisions for both issues.
workflow_decisions="$JOURNEY_TMP/workflow-decisions.jsonl"
for iss in "$ISSUE1" "$ISSUE2"; do
  node --import tsx --input-type=module - "$iss" >> "$workflow_decisions" <<'NODE'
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
done

fakes_linear_add_issue "$ISSUE1" "Add journey output file" Todo
fakes_linear_add_issue "$ISSUE2" "Add journey output file" Todo
journey_write_monitor_env  # re-writes env, now includes WAVEMILL_HOST_LOAD_5M_FILE
printf 'WAVEMILL_WORKFLOW_DECISIONS_FILE=%q\n' "$workflow_decisions" >> "$MONITOR_ENV"

journey_start_monitor
journey_set_tick_budget 90

phase_is() { [[ "$(journey_task_field "$1" phase)" == "$2" ]]; }

# Select issue 1 — it gets the single effective slot.
journey_wait_until "$ISSUE1" 5 "backlog offers $ISSUE1" journey_backlog_offers "$ISSUE1"
journey_command "select 1"

# Wait for issue 1 to reach coding; issue 2 must still be in the backlog
# because EFFECTIVE_MAX_PARALLEL=1 leaves zero free slots.
journey_wait_until "$ISSUE1" 10 "$ISSUE1 in planning" phase_is "$ISSUE1" planning
journey_wait_until "$ISSUE1" 10 "$ISSUE1 in coding"   phase_is "$ISSUE1" coding

journey_assert "$ISSUE2 stays in backlog while $ISSUE1 coding under high load" \
  journey_backlog_offers "$ISSUE2"

# Issue 1 runs to completion under high load — running task is never stopped.
journey_wait_until "$ISSUE1" 10 "$ISSUE1 in review"   phase_is "$ISSUE1" review
journey_wait_until "$ISSUE1" 15 "PR for $ISSUE1 merged" journey_pr_merged

# Lower load now, before the reap: the next monitor pass will see
# EFFECTIVE_MAX_PARALLEL=2.  Running task count is still 1 at this point.
printf '4.0\n' > "$LOAD_FILE"

# Reap issue 1 without requiring freeSlots == JOURNEY_MAX_PARALLEL, because
# the load just changed and freeSlots will catch up on the next pass.
issue1_gone() {
  local status slug
  status="$(journey_task_field "$ISSUE1" status)"
  slug="$(jq -r --arg id "$ISSUE1" '.tasks[$id].slug // "__none__"' "$STATE_FILE" 2>/dev/null)"
  [[ "$status" == "merged" || -z "$(journey_task_field "$ISSUE1" phase)" ]] \
    && [[ ! -d "$WORKTREE_ROOT/$slug" ]]
}
journey_wait_until "$ISSUE1" 5 "$ISSUE1 reaped" issue1_gone

# After issue 1 is gone and load is low, select issue 2.
journey_wait_until "$ISSUE2" 5 "backlog offers $ISSUE2 after load drop" journey_backlog_offers "$ISSUE2"
journey_command "select 1"
journey_wait_until "$ISSUE2" 10 "$ISSUE2 launched into planning after load drop" phase_is "$ISSUE2" planning

echo ""
echo "assertions:"

saw_host_load_reduction() {
  grep -q 'host load high' \
    "$JOURNEY_TMP/logs/monitor.out" \
    "$JOURNEY_TMP/logs/status.log" 2>/dev/null
}
journey_assert "status line reported host-load reduction during the run" saw_host_load_reduction

journey_assert "$ISSUE1 PR targeted integration branch and merged" \
  test "$(fakes_gh_pr_field 1 baseRefName)/$(fakes_gh_pr_field 1 state)" \
       = "$JOURNEY_INTEGRATION_BRANCH/MERGED"

journey_assert "$ISSUE2 launched (entered planning) only after load dropped" \
  phase_is "$ISSUE2" planning

journey_finish
