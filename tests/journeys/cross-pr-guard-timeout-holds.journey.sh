#!/usr/bin/env bash
# Golden journey: three tracked guard timeouts exhaust one budget, hold Ready,
# and operator re-review re-arms the guard so the passing verdict proceeds.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP cross-pr-guard-timeout-holds journey: $reason"
  exit 0
fi

ISSUE="JRN-3653"
export FAKE_AGENT_SCRIPT_DIR
FAKE_AGENT_SCRIPT_DIR="$(cd "$(dirname "$0")/fixtures/happy-path/fake-agent" && pwd)"
journey_init cross-pr-guard-timeout-holds

FAKE_INSTALL_DIR="$JOURNEY_TMP/install"
FAKE_TOOLS_DIR="$FAKE_INSTALL_DIR/tools"
mkdir -p "$FAKE_TOOLS_DIR"
ln -s "$JOURNEY_INSTALL_DIR/shared" "$FAKE_INSTALL_DIR/shared"
for entry in "$JOURNEY_INSTALL_DIR"/tools/*; do
  ln -s "$entry" "$FAKE_TOOLS_DIR/$(basename "$entry")"
done
rm -f "$FAKE_TOOLS_DIR/check-cross-pr-reverts.ts"
cp "$(dirname "$0")/fixtures/cross-pr-guard-timeout-holds/check-cross-pr-reverts.ts" \
  "$FAKE_TOOLS_DIR/check-cross-pr-reverts.ts"
printf 'TOOLS_DIR=%q\n' "$FAKE_TOOLS_DIR" >> "$MONITOR_ENV"
export CROSS_PR_GUARD_CALLS="$JOURNEY_TMP/cross-pr-guard-calls"
export WAVEMILL_CROSS_PR_GUARD_TIMEOUT_SECONDS=1
export WAVEMILL_RETRY_BACKOFF_CROSS_PR_GUARD_JOB_BASE_SECONDS=0

fakes_linear_add_issue "$ISSUE" "Hold Ready on cross-PR guard exhaustion" Todo
journey_start_monitor
journey_set_tick_budget 100
journey_wait_until "$ISSUE" 5 "backlog offers task" journey_backlog_offers "$ISSUE"
journey_command "select 1"
phase_is() { [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
journey_wait_until "$ISSUE" 5 "task enters planning" phase_is planning
journey_wait_until "$ISSUE" 8 "task enters coding" phase_is coding
journey_wait_until "$ISSUE" 10 "task enters review" phase_is review
feature_dir="$(journey_feature_dir "$ISSUE")"
exhausted() {
  [[ -f "$feature_dir/.retry-cross-pr-guard-job-exhausted" && -f "$feature_dir/.needs-attention" ]]
}
journey_wait_until "$ISSUE" 40 "three guard timeouts exhaust the job budget" exhausted
journey_assert "Ready result was not failed" test "$(jq -r '.status // empty' "$feature_dir/.ready-result.json" 2>/dev/null || true)" != failed
journey_assert "the retry bucket records the single timeout exhaustion" \
  grep -q 'timed out 3 time(s)' "$feature_dir/.retry-cross-pr-guard-job-exhausted"
journey_assert "one exhausted-job attention marker was raised" \
  jq -e '.detail.escalationBasis == "exhausted:cross-pr-guard-job"' "$feature_dir/.needs-attention"
journey_assert "no untyped Ready failure was written" test ! -e "$feature_dir/.ready-failure.json"
journey_assert "stage-failure-ready was not charged" test "$(cat "$feature_dir/.retry-stage-failure-ready-count" 2>/dev/null || echo 0)" = 0

source "$JOURNEY_INSTALL_DIR/shared/lib/transient-marker.sh"
operator_event_record "$feature_dir" "re-review" "$ISSUE" "operator re-review in golden journey"
rearmed_guard_passed() {
  [[ "$(cat "$CROSS_PR_GUARD_CALLS" 2>/dev/null || echo 0)" -ge 4 ]] \
    && jq -e '.detail.rc == 0' "$feature_dir/.cross-pr-guard-result.json" >/dev/null 2>&1
}
journey_wait_until "$ISSUE" 30 "operator re-review re-arms and passes the guard" rearmed_guard_passed
ready_completed() { [[ "$(jq -r '.status // empty' "$feature_dir/.ready-result.json" 2>/dev/null || true)" == "completed" ]]; }
journey_wait_until "$ISSUE" 10 "Ready proceeds after the passing guard verdict" ready_completed
journey_assert "three timeouts and one re-armed pass ran the guard" test "$(cat "$CROSS_PR_GUARD_CALLS")" = 4
journey_finish
