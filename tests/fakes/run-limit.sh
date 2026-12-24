#!/usr/bin/env bash
# allow-world-lifetime: this file is the one process-group watchdog for the
# shared test runners (HOK-3770); its `set -m` is the only sanctioned
# process-group launcher outside tests/fakes/lib.sh.
#
# One shared wall-clock limit for every shared test runner. Lives in a tiny
# file so tests/run-unit-tests.sh, tests/run-shell-suite.sh,
# tests/run-custom-tests.sh and tests/run-related.sh can source it without
# the full fakes world's startup overhead or env scrub (fakes_setup unsets
# WAVEMILL_*, which the runners should not inherit through just sourcing a
# process-group helper).
#
# Usage: world_run_with_limit <seconds> <label> -- <cmd> [args...]
#
# On expiry sends TERM then KILL to the child's process group, prints
# `[test-time-limit] FAIL <label> exceeded <N>s` and returns status 124
# (GNU-timeout convention). On normal completion returns the child's status.
#
# Portable across GNU and BSD userlands: no GNU `timeout`, no `stat -c`, no
# `/proc` dependency.

world_run_with_limit() {
  local limit="${1:?world_run_with_limit: limit seconds required}"
  local label="${2:?world_run_with_limit: label required}"
  shift 2
  [[ "${1:-}" == "--" ]] && shift
  [[ $# -ge 1 ]] || { echo "world_run_with_limit: command required" >&2; return 2; }
  [[ "$limit" =~ ^[0-9]+$ ]] && (( limit > 0 )) || \
    { echo "world_run_with_limit: limit must be a positive integer, got '$limit'" >&2; return 2; }

  # Watchdog sentinel: the watchdog subshell writes this file the moment it
  # decides to signal the child, so we can tell a watchdog kill apart from a
  # test that itself exited with 143/137 (e.g. a test asserting signal
  # handling). Without the sentinel, the sole evidence would be the child's
  # exit code and we would misclassify either side.
  local sentinel
  sentinel="$(mktemp "${TMPDIR:-/tmp}/wm-limit.XXXXXX")"

  set -m
  "$@" &
  local child_pid=$!
  local child_pgid
  child_pgid="$(ps -o pgid= -p "$child_pid" 2>/dev/null | tr -d ' ' || true)"
  set +m
  [[ "$child_pgid" =~ ^[0-9]+$ ]] || child_pgid="$child_pid"

  # Forward INT/TERM to the child pgid: with `set -m` the child is in its own
  # pgid, so a Ctrl-C at the user's tty reaches the runner's pgid but not the
  # child. The trap sets a sentinel and signals the group; wait returns and
  # the function tears down normally, restoring the caller's prior handlers.
  local prev_int prev_term interrupted=''
  prev_int="$(trap -p INT 2>/dev/null)"
  prev_term="$(trap -p TERM 2>/dev/null)"
  # shellcheck disable=SC2064
  trap "interrupted=INT;  kill -TERM -- -$child_pgid 2>/dev/null; true" INT
  # shellcheck disable=SC2064
  trap "interrupted=TERM; kill -TERM -- -$child_pgid 2>/dev/null; true" TERM

  # Watchdog subshell: waits `limit` seconds, then stops the group if the
  # child is still alive. One sleep, not a polling loop. The sentinel is
  # written only after SIGTERM actually goes through (kill returns 0), so a
  # child that exits on its own between the liveness check and the signal
  # is not misreported as a timeout. `kill -0 "$child_pid"` before signalling
  # the pgid narrows the recycle race: once the parent has reaped `child_pid`,
  # its pgid is free for the kernel to allocate to an unrelated group, and a
  # blind `kill -TERM -- -$child_pgid` could land on that group's processes.
  # The window between `kill -0` and `kill -TERM` remains — this call pattern
  # narrows the race but does not fully close it.
  (
    sleep "$limit"
    if kill -0 "$child_pid" 2>/dev/null && kill -TERM -- "-$child_pgid" 2>/dev/null; then
      printf 'fired' > "$sentinel"
      sleep 1
      kill -0 "$child_pid" 2>/dev/null && kill -KILL -- "-$child_pgid" 2>/dev/null || true
    fi
  ) &
  local watchdog_pid=$!

  local rc=0
  # `wait` returns on signal (bash exits wait with 128+N) and on child exit.
  # If the caller's signal landed, the trap already killed the pgid; wait
  # again to reap the child, then continue with normal teardown.
  wait "$child_pid" 2>/dev/null
  rc=$?
  if [[ -n "$interrupted" ]]; then
    wait "$child_pid" 2>/dev/null || true
  fi

  kill -0 "$watchdog_pid" 2>/dev/null && kill "$watchdog_pid" 2>/dev/null || true
  wait "$watchdog_pid" 2>/dev/null || true

  # Restore the caller's INT/TERM handlers (or clear them when there were none).
  if [[ -n "$prev_int" ]]; then eval "$prev_int"; else trap - INT; fi
  if [[ -n "$prev_term" ]]; then eval "$prev_term"; else trap - TERM; fi

  local fired=0
  [[ -s "$sentinel" ]] && fired=1
  rm -f "$sentinel"

  if [[ "$interrupted" == INT ]]; then return 130; fi
  if [[ "$interrupted" == TERM ]]; then return 143; fi
  if (( fired == 1 )); then
    printf '[test-time-limit] FAIL %s exceeded %ss\n' "$label" "$limit" >&2
    return 124
  fi
  return "$rc"
}
