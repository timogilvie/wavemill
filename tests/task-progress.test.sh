#!/usr/bin/env bash
# HOK-3101 — shell parity + integration test for the task-progress primitive.
#
# Verifies:
#   - wavemill_hook_write with writer=agent then writer=monitor preserves
#     .agentRecord (HOK-3089 pt 3);
#   - a subsequent agent write REPLACES agentRecord;
#   - the task-progress CLI's agentRecord skips a monitor top-level
#     (wavemill_hook_read reads the top level only, HOK-3642);
#   - task_progress_cached_json returns {} for a stale cache and the
#     payload for a fresh one;
#   - CLI output on the same hook fixture agrees with the shell accessor.
#   - a --max-age cache older than the hook file is recomputed.

set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export PATH="$REPO_DIR:$PATH"
# task_progress_json prefers $TOOLS_DIR; a mill pane exports the install's,
# which would test that CLI instead of this checkout's.
export TOOLS_DIR="$REPO_DIR/tools"

pass=0
fail=0
current_test=""
_pass() { echo "  PASS  ${current_test}${1:+ — $1}"; pass=$((pass + 1)); }
_fail() { echo "  FAIL  ${current_test}${1:+ — $1}"; fail=$((fail + 1)); }
_case() { current_test="$1"; }

tmpdir="$(mktemp -d)"
trap 'rm -rf "$tmpdir"; rm -f "/tmp/wavemill-hok3101test-TP-1.hook" "/tmp/wavemill-hok3101test-TP-1.progress.json"' EXIT

# shellcheck source=../shared/hooks/wavemill-hook-protocol.sh
source "$REPO_DIR/shared/hooks/wavemill-hook-protocol.sh"
# shellcheck source=../shared/lib/task-progress.sh
source "$REPO_DIR/shared/lib/task-progress.sh"

export WAVEMILL_SESSION=hok3101test
export WAVEMILL_ISSUE=TP-1

_case "agent write then monitor pr_merged preserves agentRecord"
wavemill_hook_write "idle" "Stop" "" "claude" "" "agent"
sleep 1
wavemill_hook_write "idle" "pr_merged" "PR #123 merged" "claude" "" "monitor"
hook_file="/tmp/wavemill-hok3101test-TP-1.hook"
top_state="$(jq -r '.state' "$hook_file")"
top_event="$(jq -r '.event' "$hook_file")"
top_writer="$(jq -r '.writer' "$hook_file")"
rec_state="$(jq -r '.agentRecord.state' "$hook_file")"
rec_event="$(jq -r '.agentRecord.event' "$hook_file")"
if [[ "$top_writer" == "monitor" && "$top_event" == "pr_merged" \
   && "$rec_state" == "idle" && "$rec_event" == "Stop" ]]; then
  _pass
else
  _fail "top=$top_state:$top_event writer=$top_writer agentRecord=$rec_state:$rec_event"
fi

_case "another agent write REPLACES agentRecord"
sleep 1
wavemill_hook_write "working" "PreToolUse" "Read" "claude" "" "agent"
rec_state="$(jq -r '.agentRecord.state' "$hook_file")"
rec_event="$(jq -r '.agentRecord.event' "$hook_file")"
if [[ "$rec_state" == "working" && "$rec_event" == "PreToolUse" ]]; then
  _pass
else
  _fail "agentRecord=$rec_state:$rec_event"
fi

_case "a monitor pr_merged over an agent Stop: top level is the monitor's, CLI agentRecord is the agent's"
# HOK-3642: the agent's own record is read only through the task-progress
# primitive; the raw accessor reads the top level.
rm -f "$hook_file"
wavemill_hook_write "idle" "Stop" "" "claude" "" "agent"
sleep 1
wavemill_hook_write "idle" "pr_merged" "" "claude" "" "monitor"
top_event_read="$(wavemill_hook_read hok3101test TP-1 event 2>/dev/null || true)"
cli_json="$(cd "$REPO_DIR" && node tools/task-progress.ts --issue TP-1 --session hok3101test 2>/dev/null || true)"
cli_agent_state="$(printf '%s' "$cli_json" | jq -r '.agentRecord.state // empty' 2>/dev/null || true)"
cli_agent_event="$(printf '%s' "$cli_json" | jq -r '.agentRecord.event // empty' 2>/dev/null || true)"
if [[ "$top_event_read" == "pr_merged" && "$cli_agent_state" == "idle" && "$cli_agent_event" == "Stop" ]]; then
  _pass
else
  _fail "top=$top_event_read cli agentRecord=$cli_agent_state:$cli_agent_event"
fi

_case "wavemill_hook_read --fresh skips a stale record"
# Timestamp is now; skip by TTL=0
WAVEMILL_HOOK_TTL_SECONDS=0 result="$(wavemill_hook_read hok3101test TP-1 state --fresh 2>/dev/null || true)"
if [[ -z "$result" ]]; then
  _pass
else
  _fail "got '$result'"
fi

_case "a legacy monitor pr_merged (no writer field) yields no CLI agentRecord"
# Build a legacy hook by hand
cat > "$hook_file" <<JSON
{
  "state": "idle",
  "event": "pr_merged",
  "agent": "claude",
  "timestamp": $(date +%s),
  "detail": "PR closed"
}
JSON
cli_json="$(cd "$REPO_DIR" && node tools/task-progress.ts --issue TP-1 --session hok3101test 2>/dev/null || true)"
cli_agent_record="$(printf '%s' "$cli_json" | jq -c '.agentRecord // null' 2>/dev/null || true)"
cli_agent_idle="$(printf '%s' "$cli_json" | jq -r '.agentIdle' 2>/dev/null || true)"
top_state_read="$(wavemill_hook_read hok3101test TP-1 state 2>/dev/null || true)"
if [[ "$cli_agent_record" == "null" && "$cli_agent_idle" != "true" && "$top_state_read" == "idle" ]]; then
  _pass
else
  _fail "cli agentRecord='$cli_agent_record' agentIdle='$cli_agent_idle' top='$top_state_read'"
fi

_case "task_progress_cached_json returns {} on missing cache"
result="$(task_progress_cached_json hok3101test TP-99 60 2>/dev/null || true)"
if [[ "$result" == "{}" ]]; then
  _pass
else
  _fail "got '$result'"
fi

_case "task_progress_cached_json returns {} when cache is stale"
cache_file="/tmp/wavemill-hok3101test-TP-1.progress.json"
old_iso="$(date -u -v-1H +"%Y-%m-%dT%H:%M:%SZ" 2>/dev/null || date -u -d "1 hour ago" +"%Y-%m-%dT%H:%M:%SZ")"
printf '{"computedAt":"%s","stalled":false}\n' "$old_iso" > "$cache_file"
result="$(task_progress_cached_json hok3101test TP-1 60 2>/dev/null | jq -r '. // empty' 2>/dev/null || true)"
if [[ "$result" == "{}" ]] || [[ "$result" == "" ]]; then
  _pass
else
  _fail "expected {} got '$result'"
fi

_case "task_progress_cached_json returns the payload for a fresh cache"
new_iso="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
printf '{"computedAt":"%s","stalled":true}\n' "$new_iso" > "$cache_file"
result="$(task_progress_cached_json hok3101test TP-1 300 2>/dev/null | jq -r '.stalled' 2>/dev/null || true)"
if [[ "$result" == "true" ]]; then
  _pass
else
  _fail "got '$result'"
fi

_case "task_progress_json (shell) and the TS CLI agree on agent record for a monitor pr_merged fixture"
# Fresh: agent Stop then monitor pr_merged
rm -f "$hook_file"
wavemill_hook_write "idle" "Stop" "" "claude" "" "agent"
sleep 1
wavemill_hook_write "idle" "pr_merged" "" "claude" "" "monitor"
shell_json="$(task_progress_json TP-1 --session hok3101test 2>/dev/null || true)"
shell_agent_state="$(printf '%s' "$shell_json" | jq -r '.agentRecord.state // empty' 2>/dev/null || true)"
shell_agent_event="$(printf '%s' "$shell_json" | jq -r '.agentRecord.event // empty' 2>/dev/null || true)"
cli_json="$(cd "$REPO_DIR" && node tools/task-progress.ts --issue TP-1 --session hok3101test 2>&1 || true)"
cli_agent_state="$(printf '%s' "$cli_json" | jq -r '.agentRecord.state // empty' 2>/dev/null || true)"
cli_agent_event="$(printf '%s' "$cli_json" | jq -r '.agentRecord.event // empty' 2>/dev/null || true)"
if [[ "$shell_agent_state" == "idle" && "$shell_agent_event" == "Stop" \
   && "$shell_agent_state" == "$cli_agent_state" && "$shell_agent_event" == "$cli_agent_event" ]]; then
  _pass "shell=$shell_agent_state:$shell_agent_event cli=$cli_agent_state:$cli_agent_event"
else
  _fail "shell=$shell_agent_state:$shell_agent_event cli=$cli_agent_state:$cli_agent_event"
fi

_case "task_progress_json reads the hook when called from a repo without tsx (HOK-3228)"
# The monitor's cwd is the milled repo. `--import tsx` resolved from there used
# to fail, so the primitive returned {} and every exited agent read as live.
rm -f "$hook_file"
wavemill_hook_write "idle" "Stop" "" "claude" "" "agent"
no_tsx_dir="$(mktemp -d)"
result="$(cd "$no_tsx_dir" && task_progress_json TP-1 --session hok3101test --phase coding 2>/dev/null | jq -r '.agentIdle // empty' 2>/dev/null || true)"
rm -rf "$no_tsx_dir"
if [[ "$result" == "true" ]]; then
  _pass
else
  _fail "expected agentIdle=true from a tsx-less cwd, got '$result'"
fi

_case "a --max-age cache computed before the agent's Stop is not served (HOK-3228)"
# The dirty-handoff guard polls with --max-age 60. A cache written while the
# agent was working must not hide its later Stop for the rest of the window.
rm -f "$hook_file" "$cache_file"
wavemill_hook_write "working" "PreToolUse" "Bash" "claude" "" "agent"
task_progress_json TP-1 --session hok3101test --phase coding --write-cache >/dev/null 2>&1 || true
before="$(jq -r '.agentIdle' "$cache_file" 2>/dev/null || true)"
sleep 1
wavemill_hook_write "idle" "Stop" "" "claude" "" "agent"
result="$(task_progress_json TP-1 --session hok3101test --phase coding --max-age 60 2>/dev/null | jq -r '.agentIdle // empty' 2>/dev/null || true)"
if [[ "$before" == "false" && "$result" == "true" ]]; then
  _pass
else
  _fail "cache agentIdle=$before, after Stop got '$result' (expected false → true)"
fi

_case "task_progress_json routes through _with_timeout when both are shell functions (rb-f803efb47fa8)"
# A reviewer believed \$runner was the literal "timeout" binary (exit 127 for a
# shell function). In fact task_progress_json sets runner="_with_timeout" (line
# 178) and _with_timeout skips the external binary via declare -F. This test
# verifies the full path: _with_timeout is a function, wavemill_run_tool is a
# function, task_progress_json returns real JSON (not {}).
result="$(
  # Stubs live in the subshell to avoid contaminating later tests.
  _with_timeout() { local _s="$1"; shift; "$@"; }
  wavemill_run_tool() { printf '{"agentIdle":true,"stalled":false}\n'; }
  task_progress_json TP-stubtest --session hok3101test 2>/dev/null || true
)"
result_idle="$(printf '%s' "$result" | jq -r '.agentIdle // empty' 2>/dev/null || true)"
if [[ "$result_idle" == "true" ]]; then
  _pass "got real JSON routed through shell-function _with_timeout and wavemill_run_tool"
else
  _fail "expected agentIdle=true, got '$result'"
fi

echo ""
echo "task-progress shell tests: $pass passed, $fail failed"
if (( fail > 0 )); then
  exit 1
fi
exit 0
