#!/usr/bin/env bash
# HOK-3591 companion: a no-PR review tool error is automatically retried and
# the recovered reviewer can complete successfully without operator help.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then echo "SKIP review-error-no-pr-recovery-success journey: $reason"; exit 0; fi

ISSUE="JRN-3591"
export FAKE_AGENT_SCRIPT_DIR="$(cd "$(dirname "$0")/fixtures/review-error-no-pr-recovery-success/fake-agent" && pwd)"
journey_init review-error-no-pr-recovery-success
fakes_linear_add_issue "$ISSUE" "Recover review tool error without a PR" Todo
journey_start_monitor
journey_set_tick_budget 100
journey_wait_until "$ISSUE" 5 "backlog offers $ISSUE" journey_backlog_offers "$ISSUE"
journey_command "select 1"

phase_is() { [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
review_runs() { cat "$(journey_feature_dir "$ISSUE")/.journey-review-runs" 2>/dev/null || echo 0; }
review_succeeded() {
  local dir head
  (( $(review_runs) >= 2 )) || return 1
  dir="$(journey_feature_dir "$ISSUE")"
  head="$(git -C "$dir" rev-parse HEAD)"
  node "$JOURNEY_INSTALL_DIR/tools/review-gate-remediation-cli.ts" decide-ready --state-dir "$dir" --head-sha "$head" |
    jq -e '.passes and .verdict == "ready"' >/dev/null
}
journey_wait_until "$ISSUE" 5 "task launched into planning" phase_is planning
journey_wait_until "$ISSUE" 8 "coding launched" phase_is coding
journey_wait_until "$ISSUE" 8 "review launched without a PR" phase_is review
journey_wait_until "$ISSUE" 20 "automatic no-PR recovery completed review" review_succeeded
journey_wait_until "$ISSUE" 8 "successful recovered review left review phase" phase_is ready

feature_dir="$(journey_feature_dir "$ISSUE")"
journey_assert "automatic recovery audit records null PR" jq -e '.prNumber == null' "$feature_dir/.review-rerun-request.json"
journey_assert "recovered tool verdict passes the review gate" review_succeeded
journey_assert_no_unhandled_fake_calls
journey_finish
