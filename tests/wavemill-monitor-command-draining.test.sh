#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
MILL_SCRIPT="$REPO_DIR/shared/lib/wavemill-mill.sh"
MONITOR_SCRIPT_FILE="$REPO_DIR/shared/lib/wavemill-monitor.sh"
COMMON_SCRIPT="$REPO_DIR/shared/lib/wavemill-common.sh"

source "$REPO_DIR/tests/lib/state-fixtures.sh"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

extract_function() {
  local source_file="$1"
  local function_name="$2"
  awk -v name="$function_name" '
    function brace_delta(line, stripped, opens, closes) {
      stripped = line
      gsub(/"([^"\\]|\\.)*"/, "\"\"", stripped)
      gsub(/\047([^\047\\]|\\.)*\047/, "\047\047", stripped)
      opens = gsub(/\{/, "{", stripped)
      closes = gsub(/\}/, "}", stripped)
      return opens - closes
    }
    $0 ~ "^" name "\\(\\)[[:space:]]*\\{" {
      capture = 1
      depth = 0
    }
    capture {
      print
      depth += brace_delta($0)
      if (depth == 0) {
        exit
      }
    }
  ' "$source_file"
}

now_ms() {
  perl -MTime::HiRes=time -e 'printf("%.0f\n", time() * 1000)'
}

assert_eq() {
  local label="$1" expected="$2" actual="$3"
  if [[ "$expected" != "$actual" ]]; then
    echo "FAIL: $label"
    echo "  expected: $expected"
    echo "  actual:   $actual"
    exit 1
  fi
}

assert_true() {
  local label="$1"
  if ! eval "$2"; then
    echo "FAIL: $label"
    exit 1
  fi
}

SESSION="monitor-command-drain-test"
STATE_FILE="$TMP_DIR/state.json"
COMMAND_FILE="$(bash -lc "source '$COMMON_SCRIPT'; wavemill_command_file_path '$SESSION'")"

cat > "$STATE_FILE" <<'EOF'
{
  "monitorCommandOffset": 0,
  "monitorDeferredCommands": [],
  "tasks": {}
}
EOF
rm -f "$COMMAND_FILE"

source "$COMMON_SCRIPT"

HEREDOC_CONTENT="$(cat "$MONITOR_SCRIPT_FILE")"

FUNCS_FILE="$TMP_DIR/monitor-funcs.sh"
: > "$FUNCS_FILE"
for fn in \
  monitor_command_timestamp \
  read_command_file_line_count \
  read_command_offset \
  write_command_offset \
  highest_pending_command_offset \
  queue_command_event \
  requeue_consumed_command_front \
  acknowledge_command_offset \
  monitor_list_deferred_commands \
  monitor_remove_deferred_command \
  monitor_defer_command \
  drain_command_events \
  consume_next_command \
  invalidate_backlog_prompt_state \
  launch_selected_task_lines \
  handle_enter_command \
  handle_select_command \
  handle_re_review_command \
  execute_or_defer_monitor_command \
  process_new_monitor_commands \
  process_deferred_monitor_commands \
  poll_sleep
do
  extracted="$(extract_function <(printf '%s\n' "$HEREDOC_CONTENT") "$fn")"
  if [[ -z "$extracted" ]]; then
    echo "FAIL: missing extracted function $fn"
    exit 1
  fi
  printf '%s\n\n' "$extracted" >> "$FUNCS_FILE"
done
source "$FUNCS_FILE"

log() { :; }
log_warn() { :; }
clear_task_list_display() { :; }
batch_route_selected_tasks() { return 0; }
launch_task() { LAST_LAUNCHED_SLOTS=0; }
invoke_first_wave_helper() { return 1; }
pass_task_field() { echo ""; }
monitor_task_registered() { return 1; }
resolve_phase() { echo "review"; }
read_stage_status() { echo "idle"; }
task_lifecycle_jq_filter() { echo "true"; }
review_recovery_coordinator() { return 0; }
set_task_phase() { :; }
write_stage_result() { :; }
_run_phase_launch() { return 0; }
operator_event_record() { :; }
escalate_operator_attention() { :; }
clear_stage_result() { :; }
coding_completion_accepted() { return 1; }
read_phase_config() { echo ""; }
check_stage_aborted() { return 1; }
pr_state() { echo ""; }
dispatch_task_and_persist() { LAST_LAUNCHED_SLOTS=1; }

POLL_SECONDS=10
COMMAND_QUEUE=()
COMMAND_QUEUE_OFFSETS=()
COMMAND_QUEUE_FRAMES=()
COMMAND_OFFSET_WARNED=false
REPLY=""
REPLY_OFFSET=""
LAST_BACKLOG_FETCH=0
LAST_DISPLAY=""
LAST_WAITING_MSG=""
SELECT_SHOW_ALL=false
USING_GROUPED_VIEW=false
TASK_LIST_RENDERED=0
LAST_COMMAND_LAUNCHED_SLOTS=0
REMAINING_FREE_SLOTS=0

compare_done_file="$TMP_DIR/compare.done"
rm -f "$compare_done_file"
(
  sleep 3
  now_ms > "$compare_done_file"
) &
compare_pid=$!

sleep 1
printf 'select 1 2\n' >> "$COMMAND_FILE"
drain_command_events
process_new_monitor_commands 0 "" "" "" ""
handled_at="$(now_ms)"

wait "$compare_pid"
comparison_done_at="$(cat "$compare_done_file")"

assert_true "drain/handle happens before comparison completes" "[[ $handled_at -lt $comparison_done_at ]]"
assert_eq "durable offset advances after deferred command" "1" "$(jq -r '.monitorCommandOffset' "$STATE_FILE")"
assert_eq "selection without a visible frame is refused" "0" \
  "$(jq -r '(.monitorDeferredCommands // []) | length' "$STATE_FILE")"

COMMAND_QUEUE=()
COMMAND_QUEUE_OFFSETS=()
COMMAND_QUEUE_FRAMES=()
drain_command_events
if consume_next_command; then
  echo "FAIL: consumed commands replayed after restart simulation"
  exit 1
fi

printf 'select 9\n' >> "$COMMAND_FILE"
drain_command_events
assert_eq "new command is buffered before ack" "1" "${#COMMAND_QUEUE[@]}"
assert_eq "offset stays on last acknowledged line before processing" "1" "$(jq -r '.monitorCommandOffset' "$STATE_FILE")"

COMMAND_QUEUE=()
COMMAND_QUEUE_OFFSETS=()
COMMAND_QUEUE_FRAMES=()
drain_command_events
assert_eq "unacknowledged command is drained again after restart simulation" "1" "${#COMMAND_QUEUE[@]}"
process_new_monitor_commands 0 "" "" "" ""
assert_eq "offset advances once re-drained command is handled" "2" "$(jq -r '.monitorCommandOffset' "$STATE_FILE")"

printf 'select 3\n' >> "$COMMAND_FILE"
COMMAND_QUEUE=()
COMMAND_QUEUE_OFFSETS=()
COMMAND_QUEUE_FRAMES=()
drain_command_events
process_new_monitor_commands 0 "" "" "" ""
assert_eq "later commands after the durable offset are not skipped" "3" "$(jq -r '.monitorCommandOffset' "$STATE_FILE")"
assert_eq "invisible selections are not deferred" "0" "$(jq -r '(.monitorDeferredCommands // []) | length' "$STATE_FILE")"

COMMAND_QUEUE=("select 4")
COMMAND_QUEUE_OFFSETS=()
COMMAND_QUEUE_FRAMES=()
if consume_next_command; then
  echo "FAIL: consumed malformed command queue without an offset"
  exit 1
fi
assert_eq "malformed command queue is cleared without set -u crash" "0" "${#COMMAND_QUEUE[@]}"

# A queued selection belongs to the frame visible when it was received.
RENDERED_SELECT_FROM="HOK-1|one|First|core|90|0"
queue_command_event 4 "select 1"
RENDERED_SELECT_FROM="HOK-2|two|Second|core|90|0"
consume_next_command
execute_or_defer_monitor_command new "$REPLY" "$REPLY_OFFSET" 1 "" "" "" "$RENDERED_SELECT_FROM"
assert_eq "selection from a replaced frame is refused" "invalid" "$MONITOR_COMMAND_STATUS"

# A bare Enter must never launch work unless taskSelection.enterAction=wave,
# and must not be deferred to fire later when slots free up.
for enter_action in none top-scored ""; do
  ENTER_ACTION="$enter_action"
  [[ -z "$enter_action" ]] && unset ENTER_ACTION
  for slots in 0 3; do
    handle_enter_command "enter" "$slots" '{"availableNow":["HOK-1"]}' "HOK-1|slug|title" ""
    assert_eq "enter (action=${enter_action:-unset}, slots=$slots) is refused" "invalid" "$MONITOR_COMMAND_STATUS"
    assert_eq "enter (action=${enter_action:-unset}, slots=$slots) is not deferred" "" "$MONITOR_COMMAND_DEFER_EVENT"
  done
done
ENTER_ACTION=wave
handle_enter_command "enter" 0 '{"availableNow":["HOK-1"]}' "HOK-1|slug|title" ""
assert_eq "enter with action=wave still defers while slots are full" "deferred" "$MONITOR_COMMAND_STATUS"
unset ENTER_ACTION

# HOK-3768: Replay fixture — the incident this invariant fixes. Three
# `re-review <issue>` lines typed at the mill> prompt with every admission
# slot held (free_slots=0) must still launch in the same pass, through
# process_new_monitor_commands, rather than being parked unread like the
# 2026-12-22 incident (monitorCommandOffset stuck at 0 for 2+ hours).
rm -f "$COMMAND_FILE"
cat > "$STATE_FILE" <<'EOF'
{
  "monitorCommandOffset": 0,
  "monitorDeferredCommands": []
}
EOF
fixture_workflow_state "$STATE_FILE" HOK-101 pr=101 -- HOK-102 pr=102 -- HOK-103 pr=103

for n in 101 102 103; do
  mkdir -p "$TMP_DIR/wt-$n/features/slug-$n"
done

# Scoped to this fixture: a real per-issue tracked task (slug/worktree/branch)
# with an open PR, so handle_re_review_command runs the full "launch" path
# instead of bailing out on "not tracked".
pass_task_field() {
  local issue="$1" field="$2"
  case "$field" in
    slug) echo "slug-${issue#HOK-}" ;;
    worktree) echo "$TMP_DIR/wt-${issue#HOK-}" ;;
    branch) echo "task/${issue#HOK-}" ;;
    title) echo "Task $issue" ;;
    *) echo "" ;;
  esac
}
pr_state() { echo "OPEN"; }
REREVIEW_LAUNCHED_ISSUES=()
review_recovery_coordinator() { REREVIEW_LAUNCHED_ISSUES+=("$1"); return 0; }

printf 're-review HOK-101\n' >> "$COMMAND_FILE"
printf 're-review HOK-102\n' >> "$COMMAND_FILE"
printf 're-review HOK-103\n' >> "$COMMAND_FILE"

COMMAND_QUEUE=()
COMMAND_QUEUE_OFFSETS=()
COMMAND_QUEUE_FRAMES=()
drain_command_events
assert_eq "three re-review commands are drained" "3" "${#COMMAND_QUEUE[@]}"

# Execute all three with free_slots=0 — re-review does not need a free slot
# because it replaces the reviewer of an already-allocated task.
process_new_monitor_commands 0 "" "" "" ""

assert_eq "three re-review commands launch in one pass despite free_slots=0" \
  "HOK-101 HOK-102 HOK-103" "${REREVIEW_LAUNCHED_ISSUES[*]}"
assert_eq "three re-review commands are acknowledged when slots full" "3" "$(jq -r '.monitorCommandOffset' "$STATE_FILE")"

rm -f "$COMMAND_FILE"

# HOK-3768: defer→retry path. process_new_monitor_commands always runs
# before the picker has rendered this pass's queue context ("" "" "" ""), so
# a command that needs that context to launch must be deferred rather than
# dropped, and the Phase C retry (process_deferred_monitor_commands, called
# after rendering) must pick it back up and launch it once real context is
# available.
#
# `enter` (taskSelection.enterAction=wave) is the representative case: unlike
# `select`, which is tied to a specific rendered frame and is correctly
# invalidated rather than replayed against a possibly-different frame later
# (see execute_or_defer_monitor_command's `source == deferred` guard on
# `select *`), `enter` carries no frame and genuinely retries once the wave
# helper has real queue data.
cat > "$STATE_FILE" <<'EOF'
{
  "monitorCommandOffset": 0,
  "monitorDeferredCommands": [],
  "tasks": {}
}
EOF
dispatch_task_and_persist() { LAST_LAUNCHED_SLOTS=1; }
ENTER_ACTION=wave

printf 'enter\n' >> "$COMMAND_FILE"
COMMAND_QUEUE=()
COMMAND_QUEUE_OFFSETS=()
COMMAND_QUEUE_FRAMES=()
drain_command_events
process_new_monitor_commands 1 "" "" "" ""

assert_eq "an enter with no queue context is deferred, not dropped" "1" \
  "$(jq -r '(.monitorDeferredCommands // []) | length' "$STATE_FILE")"
assert_eq "the deferred enter is acknowledged out of the raw queue" "1" \
  "$(jq -r '.monitorCommandOffset' "$STATE_FILE")"

avail_unblocked="HOK-9|slug-9|Deferred retry task|core|90|0"
invoke_first_wave_helper() { printf '{"wave":["HOK-9"],"deferred":[]}\n'; }
process_deferred_monitor_commands 1 '{"availableNow":["HOK-9"]}' "$avail_unblocked" "" ""

assert_eq "the deferred enter launches once real queue context is available" "1" "$LAST_COMMAND_LAUNCHED_SLOTS"
assert_eq "the deferred enter is removed from monitorDeferredCommands once retried" "0" \
  "$(jq -r '(.monitorDeferredCommands // []) | length' "$STATE_FILE")"
unset ENTER_ACTION
invoke_first_wave_helper() { return 1; }

rm -f "$COMMAND_FILE"
echo "PASS: monitor drains and persists commands independently of long-running lifecycle work"
