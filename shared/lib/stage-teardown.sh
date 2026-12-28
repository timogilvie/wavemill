#!/usr/bin/env bash
# HOK-3359 — the one stage-agent teardown.
#
# "May the controller end this stage agent now, and what does the record say
# afterwards?" was answered differently at eight call sites (quarantine,
# planning reap, review-capacity release, pane release, challenge abort/
# cancel, terminal cleanup). `stage_agent_teardown` is the one answer:
#
#   1. Settle  — while the HOK-3101 task-progress primitive shows the agent
#      still live, hold (non-blocking, HOK-3206) until either the agent's own
#      idle/Stop record lands, or the stage-settle grace
#      (WAVEMILL_STAGE_SETTLE_GRACE_SECONDS, default 120s) elapses since the
#      completion marker that triggered this teardown. Skippable
#      with --no-settle for operator/terminal/challenge-cancel paths that
#      have already proven the agent is done.
#   2. Terminate — the existing graceful `agent_terminate_in_pane` escalation
#      (Esc / C-c / `/exit` / C-d, then forceful escalation).
#   3. Record — append one controller-termination entry to
#      `.terminal-history.jsonl` via `wavemill_hook_write_controller_termination`
#      (shared/hooks/wavemill-hook-protocol.sh). This is an EXIT FACT, not
#      progress and not agent-liveness evidence: it is deliberately a third
#      thing, orthogonal to the two HOK-3101 invariants (see the "controller
#      exit facts" note in shared/lib/task-progress.ts). `tools/task-progress.ts`
#      reads it and reports `agentIdle=true` without moving `lastProgressAt`.
#   4. Kill the window (unless --keep-window).
#
# Usage:
#   stage_agent_teardown <issue> <feature_dir> <reason> \
#       [--phase <phase>] [--worktree <wt_dir>] [--marker <path>] \
#       [--keep-window] [--no-settle] [--no-record]
#
# Returns:
#   0 — torn down (window killed unless --keep-window) and recorded.
#   2 — pending: the agent is still settling; the caller re-enters next tick.
#   1 — failure: the window is still present after the kill attempt. The
#       record step (if not suppressed) has already run.
#
# Every dependency here is optional at source time (agent-adapters.sh, the
# hook protocol, and wavemill-monitor.sh's grace constant are not always
# loaded alongside wavemill-common.sh), so every external call is guarded
# with `declare -F` and degrades to a safe no-op rather than aborting the
# caller.

if [[ -n "${WAVEMILL_STAGE_TEARDOWN_SH_LOADED:-}" ]]; then
  return 0
fi
WAVEMILL_STAGE_TEARDOWN_SH_LOADED=1

# The named reason used when force-quitting or resuming kills the session.
# Reused at all three callsites (quit, mill startup, launch-attempt cleanup)
# to ensure consistent recording and replay detection.
readonly WAVEMILL_SESSION_TEARDOWN_REASON="operator-quit"

# HOK-3227: the settle grace reads the tick clock seam (wall clock unless a
# golden journey sets WAVEMILL_TICK_CLOCK_FILE), matching bounded-retry.sh /
# condition-reconciler.sh — otherwise a journey asserting the grace elapsed
# would have to wait out the real 120s.
if [[ -f "$(dirname "${BASH_SOURCE[0]}")/mill-clock.sh" ]]; then
  # shellcheck source=mill-clock.sh
  source "$(dirname "${BASH_SOURCE[0]}")/mill-clock.sh"
fi
declare -F mill_clock_now >/dev/null 2>&1 || mill_clock_now() { date +%s; }

# Grace seconds for the settle phase (HOK-3602). Reads the env var directly
# so stage-teardown.sh never hard-depends on the monitor script.
_stage_teardown_grace_seconds() {
  local grace="${WAVEMILL_STAGE_SETTLE_GRACE_SECONDS:-${WAVEMILL_CODING_DIRTY_HANDOFF_GRACE_SECONDS:-120}}"
  [[ "$grace" =~ ^[0-9]+$ ]] || grace=120
  printf '%s\n' "$grace"
}

# The marker file whose mtime anchors the settle grace, when the caller does
# not pass --marker explicitly. No new markers (HOK-3359 "not in scope") —
# this reuses the completion markers that already exist per phase.
_stage_teardown_default_marker() {
  local feature_dir="$1" phase="$2"
  case "$phase" in
    coding) printf '%s\n' "$feature_dir/.coding-complete" ;;
    planning) printf '%s\n' "$feature_dir/.plan-approved" ;;
    *) printf '\n' ;;
  esac
}

_stage_teardown_mtime_epoch() {
  local path="$1" result
  # Each attempt's output is captured in isolation before being trusted: on
  # GNU coreutils, `-f` means "file system status" (no argument), not BSD's
  # format flag, so a failing BSD-style call can still print unrelated
  # filesystem text to stdout ahead of its nonzero exit. A bare `||` chain
  # would let that leak into the next attempt's output within the same
  # command substitution at the call site; capturing per attempt and
  # validating with the digit regex avoids that.
  result="$(stat -f %m "$path" 2>/dev/null)" && [[ "$result" =~ ^[0-9]+$ ]] && { printf '%s\n' "$result"; return 0; }
  result="$(stat -c %Y "$path" 2>/dev/null)" && [[ "$result" =~ ^[0-9]+$ ]] && { printf '%s\n' "$result"; return 0; }
  date +%s
}

stage_agent_teardown() {
  local issue="$1" feature_dir="$2" reason="$3"
  shift 3

  local phase="" worktree="" marker="" keep_window=0 no_settle=0 no_record=0
  while (( $# > 0 )); do
    case "$1" in
      --phase) phase="$2"; shift 2 ;;
      --worktree) worktree="$2"; shift 2 ;;
      --marker) marker="$2"; shift 2 ;;
      --keep-window) keep_window=1; shift ;;
      --no-settle) no_settle=1; shift ;;
      --no-record) no_record=1; shift ;;
      *) shift ;;
    esac
  done

  [[ -n "$issue" && -n "$feature_dir" ]] || return 1
  [[ -n "$worktree" ]] || worktree="$(dirname "$(dirname "$feature_dir")")"
  local slug session
  slug="$(basename "$feature_dir")"
  session="${SESSION:-${WAVEMILL_SESSION:-wavemill}}"

  # --- Phase 1: settle ------------------------------------------------------
  local disposition settled=0
  if (( no_settle == 0 )) && [[ -n "$phase" ]] && declare -F stage_agent_disposition >/dev/null 2>&1; then
    disposition="$(stage_agent_disposition "$issue" "$feature_dir" "$worktree" "" "$phase")"
    [[ "$(jq -r '.kind // empty' <<<"$disposition" 2>/dev/null)" == "settled" ]] && settled=1
  fi
  if (( no_settle == 0 && settled == 0 )); then
    local grace now start
    grace="$(_stage_teardown_grace_seconds)"
    now="$(mill_clock_now)"
    [[ -n "$marker" ]] || marker="$(_stage_teardown_default_marker "$feature_dir" "$phase")"
    # The grace is anchored to the completion marker that triggered this
    # teardown; without such a marker there is nothing to wait for and
    # latching `pending` would stall the caller forever. Treat "no marker"
    # as "already elapsed" so the teardown proceeds to terminate — a caller
    # that genuinely wants to hold on a different signal must pass --marker.
    # allow-completion-gate: the marker mtime anchors teardown grace only
    if [[ -n "$marker" && -f "$marker" ]]; then
      start="$(_stage_teardown_mtime_epoch "$marker")"
      [[ "$start" =~ ^[0-9]+$ ]] || start="$now"
      if (( now - start < grace )); then
        return 2
      fi
    fi
    # Grace elapsed (or no marker to anchor it) — proceed to terminate.
  fi

  # --- Phase 2: terminate ----------------------------------------------------
  local target=""
  if command -v tmux >/dev/null 2>&1 && declare -F _tmux_task_window_target >/dev/null 2>&1; then
    target="$(_tmux_task_window_target "$session" "$issue" "$slug" "${STATE_FILE:-}" "$worktree" 2>/dev/null || true)"
  fi
  if [[ -n "$target" ]] && declare -F agent_terminate_in_pane >/dev/null 2>&1; then
    if [[ "$reason" == "codex-model-retirement" ]]; then
      agent_terminate_in_pane "$session" "$target" 10 --no-input || true
    else
      agent_terminate_in_pane "$session" "$target" 10 || true
    fi
  fi

  # --- Phase 3: record -------------------------------------------------------
  if (( no_record == 0 )); then
    if ! declare -F wavemill_hook_write_controller_termination >/dev/null 2>&1; then
      local hook_protocol="${WAVEMILL_HOOK_PROTOCOL:-${LIB_DIR:-${REPO_DIR:-.}/shared/lib}/../hooks/wavemill-hook-protocol.sh}"
      [[ -f "$hook_protocol" ]] || hook_protocol="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." 2>/dev/null && pwd)/hooks/wavemill-hook-protocol.sh"
      if [[ -f "$hook_protocol" ]]; then
        # shellcheck disable=SC1090
        source "$hook_protocol" || true
      fi
    fi
    if declare -F wavemill_hook_write_controller_termination >/dev/null 2>&1; then
      wavemill_hook_write_controller_termination "$issue" "$feature_dir" "$reason" "$phase" "$session" || true
    fi
  fi

  # --- Phase 4: kill the window ----------------------------------------------
  if (( keep_window == 1 )); then
    return 0
  fi
  if [[ -z "$target" ]] || ! command -v tmux >/dev/null 2>&1; then
    return 0
  fi
  local joined_target
  joined_target="$(_tmux_target_join "$session" "$target" 2>/dev/null || printf '%s' "$target")"
  tmux kill-window -t "$joined_target" 2>/dev/null || true
  if declare -F _tmux_window_target_exists >/dev/null 2>&1 && _tmux_window_target_exists "$session" "$target"; then
    return 1
  fi
  return 0
}

# HOK-3747: Teardown all active stage agents before killing the session on quit
# or resume. Reads workflow-state.json and calls stage_agent_teardown for each
# active task (outcome="active", phase in planning/coding/review).
#
# Usage:
#   wavemill_teardown_active_stages_for_quit <state_file>
#
# Returns:
#   0 — all stages torn down (or no active stages found)
#   1 — failure during enumeration or teardown
#
# This helper pre-settles all stage agents and records their controller-exit
# facts before the session dies, so resume can distinguish operator-quit from
# a crash.
wavemill_teardown_active_stages_for_quit() {
  local state_file="${1:-.}"
  [[ -f "$state_file" ]] || return 0

  # Enumerate active tasks with phases, extract issue, slug, worktree, phase.
  # wm_workflow_outcome is a jq def owned by wavemill-common.sh
  # (task_lifecycle_jq_defs); without task_lifecycle_jq_filter prepending it,
  # the filter fails to compile and this loop would silently no-op.
  local jq_filter='.tasks | to_entries[] |
      select(
        .value.phase != null and
        (.value.phase | IN("planning", "coding", "review"))
      ) |
      select(
        ((.value | wm_workflow_outcome) // "active") == "active"
      ) |
      [.key, (.value.slug // ""), (.value.worktree // ""), .value.phase] |
      @tsv'
  if declare -F task_lifecycle_jq_filter >/dev/null 2>&1; then
    jq_filter="$(task_lifecycle_jq_filter "$jq_filter")"
  fi
  local line issue slug wt_dir phase
  while IFS=$'\t' read -r issue slug wt_dir phase; do
    [[ -n "$issue" && -n "$slug" ]] || continue
    [[ -n "$wt_dir" ]] || wt_dir="${WORKTREE_ROOT}/${slug}"
    local feature_dir="${wt_dir}/features/${slug}"
    log "debug" "Tearing down $phase stage for $issue (feature_dir=$feature_dir)"
    stage_agent_teardown "$issue" "$feature_dir" "$WAVEMILL_SESSION_TEARDOWN_REASON" \
      --phase "$phase" --worktree "$wt_dir" --no-settle || true
  done < <(jq -r "$jq_filter" "$state_file" 2>/dev/null || true)

  return 0
}
