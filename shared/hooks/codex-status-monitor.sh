#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=shared/hooks/wavemill-hook-protocol.sh
source "$SCRIPT_DIR/wavemill-hook-protocol.sh"

CODEX_CAPACITY_MESSAGE="Selected model is at capacity. Please try a different model."
CODEX_CAPACITY_REASON="model_at_capacity"

# Outside a wavemill-launched environment, act as a sink instead of exiting
# immediately. Exiting here would close the downstream side of the Codex JSON
# pipeline and can cause Codex to abort with a broken pipe.
if [[ -z "${WAVEMILL_SESSION:-}" ]] || [[ -z "${WAVEMILL_ISSUE:-}" ]] || ! command -v jq >/dev/null 2>&1; then
  cat >/dev/null || true
  exit 0
fi

# Read Codex JSONL events from stdin and map them onto the shared wavemill
# status protocol. Unknown events are ignored; end-of-stream marks the
# session as idle so crashed or exited agents do not remain "working" forever.

last_state=""
completed=false
# HOK-3642: track the Codex thread id as it arrives on the stream. This id
# is stamped on every hook write as the sessionRef, so the reader in
# task-progress.ts can filter records to the launched thread. It is NOT read
# from $WAVEMILL_SESSION: child processes inherit the env.
last_thread_id=""
while IFS= read -r line; do
  [[ -n "$line" ]] || continue

  # Extract event type and detail from JSONL
  event=$(printf '%s\n' "$line" | jq -r '.type // empty' 2>/dev/null || true)
  [[ -n "$event" ]] || continue

  # HOK-3642: capture thread id on thread.started so every subsequent write
  # carries the correct sessionRef.
  if [[ "$event" == "thread.started" ]]; then
    tid=$(printf '%s\n' "$line" | jq -r '.thread_id // .thread.id // .payload.id // empty' 2>/dev/null || true)
    [[ -n "$tid" ]] && last_thread_id="$tid"
  fi

  detail=""
  case "$event" in
    response_item)
      payload_type=$(printf '%s\n' "$line" | jq -r '.payload.type // empty' 2>/dev/null || true)
      case "$payload_type" in
        function_call)
          detail=$(printf '%s\n' "$line" | jq -r '.payload.function.name // empty' 2>/dev/null || true)
          wavemill_hook_write "working" "$event" "$detail" "codex" "" "" "$last_thread_id"
          last_state="working"
          ;;
        function_call_output|tool_result)
          wavemill_hook_write "working" "$event" "$payload_type" "codex" "" "" "$last_thread_id"
          last_state="working"
          ;;
      esac
      ;;
    exec_command|tool_use|function_call|agent_message)
      wavemill_hook_write "working" "$event" "" "codex" "" "" "$last_thread_id"
      last_state="working"
      ;;
    notification)
      detail=$(printf '%s\n' "$line" | jq -r '.message // .text // empty' 2>/dev/null || true)
      wavemill_hook_write "waiting" "$event" "$detail" "codex" "" "" "$last_thread_id"
      last_state="waiting"
      ;;
    error|agent_error|execution_error|api_error)
      detail=$(printf '%s\n' "$line" | jq -r '.error.message // .message // .error // .text // empty' 2>/dev/null || true)
      if [[ -z "$detail" ]]; then
        detail=$(printf '%s\n' "$line" | jq -r '.error_type // .type // empty' 2>/dev/null || true)
      fi
      if [[ -z "$detail" ]]; then
        detail=$(printf '%s\n' "$line" | jq -r '.error // empty' 2>/dev/null | head -c 200 || true)
      fi
      if [[ "$detail" == "$CODEX_CAPACITY_MESSAGE" || "$detail" == *"$CODEX_CAPACITY_MESSAGE"* ]]; then
        wavemill_hook_write "error" "model_capacity" "${CODEX_CAPACITY_REASON}: $CODEX_CAPACITY_MESSAGE" "codex" "" "" "$last_thread_id"
      else
        wavemill_hook_write "error" "$event" "$detail" "codex" "" "" "$last_thread_id"
      fi
      last_state="error"
      ;;
    task_complete|agent_turn_complete|response.completed|response_complete)
      wavemill_hook_write "idle" "$event" "" "codex" "" "" "$last_thread_id"
      last_state="idle"
      completed=true
      ;;
  esac
done

stderr_snippet=""
if [[ -n "${CODEX_STDERR_LOG:-}" ]] && [[ -s "$CODEX_STDERR_LOG" ]]; then
  stderr_snippet="$(head -c 200 "$CODEX_STDERR_LOG" 2>/dev/null | tr '\n' ' ' | tr '\r' ' ' || true)"
fi

# Stream ended. Preserve explicit errors, mark successful completions as idle,
# and treat unexpected EOF as an error so the dashboard does not show a dead
# agent as still running or cleanly exited.
if [[ "$last_state" != "error" ]]; then
  if [[ "$completed" == "true" ]]; then
    wavemill_hook_write "idle" "stream_end" "" "codex" "" "" "$last_thread_id"
  else
    detail="unexpected termination"
    if [[ -n "$stderr_snippet" ]]; then
      detail="${detail}: ${stderr_snippet}"
    fi
    wavemill_hook_write "error" "unexpected_eof" "$detail" "codex" "" "" "$last_thread_id"
  fi
fi
