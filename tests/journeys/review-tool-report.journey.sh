#!/usr/bin/env bash
# Golden journey (HOK-3448, HOK-3800): a Claude reviewer that tries the CLI's
# built-in ReportFindings tool and then answers with the contract JSON
# completes as one review, with the JSON's findings and direct execution
# identity, from exactly one CLI invocation. The review call denies the tool,
# so the JSON contract is the only report channel.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP review-tool-report journey: $reason"
  exit 0
fi

# A valid task id: a two-hyphen id fails task-identity parsing, so Linear
# state is never rendered for it.
ISSUE="JRN-48"
export FAKE_AGENT_SCRIPT_DIR
FAKE_AGENT_SCRIPT_DIR="$(cd "$(dirname "$0")/fixtures/review-tool-report/fake-agent" && pwd)"
journey_init review-tool-report
fakes_linear_add_issue "$ISSUE" "Add journey output file" Todo

journey_start_monitor
journey_set_tick_budget 60
journey_wait_until "$ISSUE" 5  "backlog offers $ISSUE" journey_backlog_offers "$ISSUE"
journey_command "select 1"

phase_is() { [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }

journey_wait_until "$ISSUE" 5  "task launched into planning" phase_is planning
journey_wait_until "$ISSUE" 8  "coding launched"             phase_is coding
journey_wait_until "$ISSUE" 8  "review launched"             phase_is review
journey_wait_until "$ISSUE" 30 "PR merged by tend"           journey_pr_merged

fd="$(journey_feature_dir "$ISSUE")"
journey_assert "review stage result is completed" \
  test "$(jq -r '.status' "$fd/.review-result.json" 2>/dev/null)" = "completed"
journey_assert "review stage preserves direct Claude identity" \
  test "$(jq -r '.artifacts.reviewExecutedIdentity.substantiveAnalysis.source' "$fd/.review-result.json" 2>/dev/null)" = "artifact"
journey_assert "review stage preserves executed review model" \
  test "$(jq -r '.artifacts.reviewExecutedIdentity.substantiveAnalysis.resolvedModel' "$fd/.review-result.json" 2>/dev/null)" = "claude-sonnet-5"
# Cost evidence is the owned helper:json-code-review session metered by the
# SDK (REQ-F4), asserted by journey_assert_session_ownership below; the stage
# result's artifacts.usage is native-reviewer-only.
journey_assert ".review-tool-report-result.json verdict is ready" \
  test "$(jq -r '.verdict' "$fd/.review-tool-report-result.json" 2>/dev/null)" = "ready"
journey_assert ".review-tool-report-result.json has 3 warnings" \
  test "$(jq -r '[.codeReviewFindings[] | select(.severity == "warning")] | length' "$fd/.review-tool-report-result.json" 2>/dev/null)" = "3"
journey_assert ".review-tool-report-result.json has 0 blockers" \
  test "$(jq -r '[.codeReviewFindings[] | select(.severity == "blocker")] | length' "$fd/.review-tool-report-result.json" 2>/dev/null)" = "0"

journey_wait_until "$ISSUE" 8  "task reaped after merge"     journey_task_reaped "$ISSUE"

journey_assert_landed "$ISSUE"
journey_assert_session_ownership "$ISSUE" planning coding review helper:json-code-review

# Only the review call carries the reviewer that tries the tool; the fake logs
# what the CLI did with that attempt.
review_calls="$(jq -s '[.[] | select(.reportTool)]' "$FAKE_ROOT/logs/judge-calls.jsonl" 2>/dev/null || echo '[]')"
journey_assert "exactly one review CLI invocation" \
  test "$(jq 'length' <<<"$review_calls")" = "1"
journey_assert "the review call denied the ReportFindings tool" \
  test "$(jq -r '.[0] | "\(.reportToolOffered) \(.reportTool)"' <<<"$review_calls")" = "false denied"

journey_finish
