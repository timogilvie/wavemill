#!/usr/bin/env bash
# Golden journey: one task from backlog selection to merged and reaped.
#
# Protects against: any break in the plan → code → review → ready → tend merge
# → reap chain across real module boundaries — e.g. a reader that expects a
# field the writer never produces (HOK-3212), or a hand-off whose two sides
# disagree on shape (the reconciler never applying wm:ready).
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP happy-path journey: $reason"
  exit 0
fi

ISSUE="JRN-1"
# The review phase invokes the real adapter against the shared CLI fake.
export FAKE_AGENT_SCRIPT_DIR
FAKE_AGENT_SCRIPT_DIR="$(cd "$(dirname "$0")/fixtures/happy-path/fake-agent" && pwd)"
journey_init happy-path
fakes_linear_add_issue "$ISSUE" "Add journey output file" Todo

journey_start_monitor
journey_set_tick_budget 60
# The operator picks the first backlog task, as from the mill prompt.
journey_wait_until "$ISSUE" 5  "backlog offers $ISSUE" journey_backlog_offers "$ISSUE"
journey_command "select 1"

phase_is() { [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }

# Budgets are monitor ticks (passes), not seconds.
journey_wait_until "$ISSUE" 5  "task launched into planning" phase_is planning
TASK_RUN_ID="$(journey_task_field "$ISSUE" runId)"
# HOK-3476: the SDK task_attempt/v1 run id minted alongside runId.
TASK_SDK_RUN_ID="$(journey_task_field "$ISSUE" sdkRunId)"
# HOK-3403: a workflow-state writer dies while its owner-stamped lock is held.
# The real monitor must reclaim it on its next state write and finish the task.
lock_ready="$JOURNEY_TMP/killed-state-writer.ready"
fakes_spawn bash -c 'source "$1"; state_lock_acquire "$2" 100 0.01 journey-killed-writer; : > "$3"; exec sleep 300' \
  _ "$JOURNEY_INSTALL_DIR/shared/lib/state-lock.sh" "$STATE_FILE.lock" "$lock_ready"
lock_writer_pid="$FAKES_LAST_SPAWN_PID"
for _ in {1..100}; do
  [[ -f "$lock_ready" ]] && break
  sleep 0.05
done
[[ -f "$lock_ready" ]] || journey_fail "writer did not acquire workflow-state lock"
kill -KILL "$lock_writer_pid"
wait "$lock_writer_pid" 2>/dev/null || true
journey_assert "killed writer left its owner-stamped lock" test -f "$STATE_FILE.lock/owner.json"
journey_wait_until "$ISSUE" 8  "coding launched"             phase_is coding
journey_wait_until "$ISSUE" 8  "review launched"             phase_is review
journey_wait_until "$ISSUE" 15 "PR merged by tend"           journey_pr_merged
journey_wait_until "$ISSUE" 8  "task reaped after merge"     journey_task_reaped "$ISSUE"

echo ""
echo "assertions:"
journey_assert_landed "$ISSUE"
# Recovery's run fence must survive the complete normal path and cleanup.
for stage in planning coding review ready; do
  journey_assert "$stage completion retains the launched task run" \
    jq -e --arg run "$TASK_RUN_ID" '.runId == $run' "$REPO_DIR/.wavemill/evals/artifacts/$ISSUE/.$stage-result.json"
done
# HOK-3476: every real stage launch mints and carries an SDK task_attempt/v1
# stage-attempt ref through to completion, joinable on the task's sdkRunId —
# both the stage-result file and its launch's session-ownership row.
for stage in planning coding review; do
  journey_assert "$stage result carries an SDK attempt ref under the task's run" \
    jq -e --arg run "$TASK_SDK_RUN_ID" --arg task "$ISSUE" \
      '.attemptRef.run_id == $run and .attemptRef.task_id == $task and (.attemptRef.stage_attempt_id | length) > 0' \
      "$REPO_DIR/.wavemill/evals/artifacts/$ISSUE/.$stage-result.json"
  journey_assert "$stage launch's ownership row carries the same SDK attempt ref" \
    jq -es --arg run "$TASK_SDK_RUN_ID" --arg stage "$stage" \
      '[.[] | select(.type == "launch" and .stage == $stage)] as $rows | ($rows | length) > 0 and all($rows[]; .attemptRef.run_id == $run)' \
      "$REPO_DIR/.wavemill/evals/artifacts/$ISSUE/.session-ownership.jsonl"
done
journey_assert "the happy path creates no retired ledger database" \
  test ! -e "$REPO_DIR/.wavemill/ledger.sqlite"
journey_assert "the happy path creates no retired duplicate audit" \
  test ! -e "$REPO_DIR/.wavemill/side-effect-duplicates.jsonl"
journey_assert "post-merge eval completed without operator attention" \
  test "$JOURNEY_SAW_ATTENTION" = "0"
journey_assert_session_ownership "$ISSUE" planning coding review helper:json-code-review
# HOK-3474: replay a repo-scoped provider home after reap. Every consumer must
# recover the same owned coding evidence even though its cwd no longer exists.
node --import tsx "$JOURNEY_INSTALL_DIR/tests/journeys/fixtures/happy-path/provider-transcript-replay.ts" "$REPO_DIR" "$ISSUE"

journey_finish
