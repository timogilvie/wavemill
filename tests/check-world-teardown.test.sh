#!/usr/bin/env bash
# Replay fixture for HOK-3770: fakes_teardown_world stops every process the
# world started, including unregistered stragglers that have FAKE_ROOT in
# their environment (e.g. agents in tmux panes that survive kill-server).
#
# Without the env-scan fix in fakes_kill_world_stragglers, assertion 2 below
# (the unregistered process) would fail because the straggler keeps running
# after teardown.

set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# Source the fakes library.
# shellcheck source=fakes/lib.sh
source tests/fakes/lib.sh

TMP_SCRATCH="$(mktemp -d -t wm-check-world-teardown-XXXXXX)"
trap 'rm -rf "$TMP_SCRATCH"' EXIT

fakes_setup "$TMP_SCRATCH"

# 1. Registered process: simulates a long-lived child launched via fakes_spawn.
fakes_spawn sleep 300
REGISTERED_PID="$FAKES_LAST_SPAWN_PID"

# 2. Unregistered straggler: simulates an agent in a tmux pane that was NOT
# registered via fakes_spawn.  It inherits FAKE_ROOT from the environment
# (fakes_setup exports it) so the env-scan can find it.
sleep 300 &
STRAGGLER_PID=$!

# Give both a moment to be in the process table.
sleep 0.1

# --- Teardown ---
fakes_teardown_world "$WORLD_RECORD"

# Allow processes a moment to die (kernel needs to process the signal).
sleep 0.2

fail=0

# Assert 1: registered process is gone.
if kill -0 "$REGISTERED_PID" 2>/dev/null; then
  echo "FAIL: registered process (pid=$REGISTERED_PID) is still running after teardown" >&2
  kill -KILL "$REGISTERED_PID" 2>/dev/null || true
  fail=1
else
  echo "ok: registered process (pid=$REGISTERED_PID) stopped"
fi

# Assert 2: unregistered straggler is gone (requires fakes_kill_world_stragglers).
if kill -0 "$STRAGGLER_PID" 2>/dev/null; then
  echo "FAIL: unregistered straggler (pid=$STRAGGLER_PID) is still running after teardown" >&2
  kill -KILL "$STRAGGLER_PID" 2>/dev/null || true
  fail=1
else
  echo "ok: unregistered straggler (pid=$STRAGGLER_PID) stopped"
fi

# Assert 3: world record is removed.
if [[ -f "$WORLD_RECORD" ]]; then
  echo "FAIL: world record still exists: $WORLD_RECORD" >&2
  fail=1
else
  echo "ok: world record removed"
fi

# Assert 4: world dir is removed.
if [[ -d "$TMP_SCRATCH" ]]; then
  echo "FAIL: world dir still exists: $TMP_SCRATCH" >&2
  fail=1
else
  echo "ok: world dir removed"
fi

exit "$fail"
