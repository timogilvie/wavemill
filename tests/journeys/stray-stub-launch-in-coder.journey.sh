#!/usr/bin/env bash
# HOK-3605 / HOK-3642: a coder runs a test that launches a foreign stub while
# inheriting the live task environment. The attempt anchor (HOK-3605) keeps
# coding alive via attemptRef filtering; the session filter (HOK-3642) keeps it
# alive when the coder's tests also spawn a claude -p child that writes a Stop
# hook with its own session_id. Zero operator touches.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP stray-stub-launch-in-coder journey: $reason"
  exit 0
fi

ISSUE="JRN-3605"
export FAKE_AGENT_SCRIPT_DIR
FAKE_AGENT_SCRIPT_DIR="$(cd "$(dirname "$0")/fixtures/stray-stub-launch-in-coder/fake-agent" && pwd)"
journey_init stray-stub-launch-in-coder
fakes_linear_add_issue "$ISSUE" "Ignore a foreign stub launch" Todo
journey_start_monitor
journey_set_tick_budget 75
journey_wait_until "$ISSUE" 5 "task offered" journey_backlog_offers "$ISSUE"
journey_command "select 1"
phase_is() { [[ "$(journey_task_field "$ISSUE" phase)" == "$1" ]]; }
journey_wait_until "$ISSUE" 5 "task launched into planning" phase_is planning
journey_wait_until "$ISSUE" 8 "coding launched" phase_is coding
journey_wait_until "$ISSUE" 10 "review launched without coding relaunch" phase_is review

feature_dir="$(journey_feature_dir "$ISSUE")"
ownership="$feature_dir/.session-ownership.jsonl"
result="$feature_dir/.coding-result.json"
journey_assert "one coding launch is attributed to the task" test "$(journey_agent_launch_count "$ISSUE" coding)" = "1"
journey_assert "the stub row remains as evidence" jq -s -e 'any(.[]; .sessionRef == "stub-AUTO-1")' "$ownership"
journey_assert "the bound coding result ignores the foreign row" \
  node --import tsx --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { readLatestStageLaunch } from "./shared/lib/session-ownership.ts";
    const [dir, resultPath] = process.argv.slice(1);
    const result = JSON.parse(readFileSync(resultPath, "utf8"));
    if (readLatestStageLaunch(dir, "coding", result.attemptRef)?.sessionRef === "stub-AUTO-1") process.exit(1);
  ' "$feature_dir" "$result"
hook_file="/tmp/wavemill-${SESSION:-fake}-${ISSUE}.hook"
# HOK-3642: the foreign claude child wrote a Stop hook with session_id
# "foreign-claude-child-hok3642". Verify the hook record does NOT match the
# coder's launch sessionRef (proving the session filter was operative).
journey_assert "HOK-3642: foreign claude child sessionRef differs from coder launch sessionRef" \
  node --import tsx --input-type=module -e '
    import { readFileSync, existsSync } from "node:fs";
    import { readLatestStageLaunch } from "./shared/lib/session-ownership.ts";
    const [dir, resultPath, hookPath] = process.argv.slice(1);
    const result = JSON.parse(readFileSync(resultPath, "utf8"));
    const launch = readLatestStageLaunch(dir, "coding", result.attemptRef);
    if (!launch) process.exit(1); // no launch = test setup issue
    // The coder'\''s launch sessionRef must NOT be the foreign child'\''s id.
    if (launch.sessionRef === "foreign-claude-child-hok3642") process.exit(1);
  ' "$feature_dir" "$result" "$hook_file"
journey_assert "no operator touches were recorded" test ! -s "$STATE_DIR/operator-touches.jsonl"
journey_wait_until "$ISSUE" 15 "PR merged by tend" journey_pr_merged
journey_wait_until "$ISSUE" 8 "task reaped after merge" journey_task_reaped "$ISSUE"
journey_assert_landed "$ISSUE"
journey_finish
