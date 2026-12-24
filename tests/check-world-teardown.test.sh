#!/usr/bin/env bash
# HOK-3770 replay (incident fixture:
# tests/fixtures/incident-replay/real/hok3770-leaked-journey-agents/incident.json).
# One behavioural fixture per invariant in the fix:
#
# 1. fakes_teardown_world stops every process the world started, including
#    stragglers that have FAKE_ROOT in their environment (REQ-F1 / REQ-F6).
# 2. world_run_with_limit kills a test whose body never terminates, prints the
#    required FAIL line, reports path, and returns 124 (REQ-F3).
# 3. world_run_with_limit returns the child's own exit status on a normal
#    completion, so a passing test is still a passing test.

set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# shellcheck source=fakes/lib.sh
source tests/fakes/lib.sh

TMP_SCRATCH="$(mktemp -d -t wm-check-world-teardown-XXXXXX)"
trap 'rm -rf "$TMP_SCRATCH"' EXIT

fakes_setup "$TMP_SCRATCH"

# ── 1. Single-owner teardown kills registered and straggler processes.
# The straggler path depends on /proc/<pid>/environ reads (Linux-only); CI runs
# on Linux, but a mill developer running this test locally on macOS skips the
# straggler assertion to avoid a spurious failure.
SKIP_STRAGGLER_ASSERTION=0
if [[ ! -d /proc ]]; then
  SKIP_STRAGGLER_ASSERTION=1
  echo "note: /proc not present; skipping straggler assertion (Linux-only path)"
fi

fakes_spawn sleep 300
REGISTERED_PID="$FAKES_LAST_SPAWN_PID"

# Unregistered straggler: an agent in a tmux pane that inherits FAKE_ROOT.
sleep 300 &
STRAGGLER_PID=$!

sleep 0.1

fakes_teardown_world "$WORLD_RECORD"

sleep 0.2

fail=0

if kill -0 "$REGISTERED_PID" 2>/dev/null; then
  echo "FAIL: registered process (pid=$REGISTERED_PID) is still running after teardown" >&2
  kill -KILL "$REGISTERED_PID" 2>/dev/null || true
  fail=1
else
  echo "ok: registered process (pid=$REGISTERED_PID) stopped"
fi

if (( SKIP_STRAGGLER_ASSERTION == 1 )); then
  kill -KILL "$STRAGGLER_PID" 2>/dev/null || true
  echo "ok: skipped unregistered-straggler assertion (no /proc)"
elif kill -0 "$STRAGGLER_PID" 2>/dev/null; then
  echo "FAIL: unregistered straggler (pid=$STRAGGLER_PID) is still running after teardown" >&2
  kill -KILL "$STRAGGLER_PID" 2>/dev/null || true
  fail=1
else
  echo "ok: unregistered straggler (pid=$STRAGGLER_PID) stopped"
fi

if [[ -f "$WORLD_RECORD" ]]; then
  echo "FAIL: world record still exists: $WORLD_RECORD" >&2
  fail=1
else
  echo "ok: world record removed"
fi

if [[ -d "$TMP_SCRATCH" ]]; then
  echo "FAIL: world dir still exists: $TMP_SCRATCH" >&2
  fail=1
else
  echo "ok: world dir removed"
fi

# ── 2. Idempotent teardown: a second call returns 0 without error.
set +e
fakes_teardown_world "$WORLD_RECORD"
second_rc=$?
set -e
if (( second_rc != 0 )); then
  echo "FAIL: second fakes_teardown_world call returned $second_rc (expected 0)" >&2
  fail=1
else
  echo "ok: idempotent teardown returns 0 on second call"
fi

# ── 3. world_run_with_limit kills a hung test and prints the FAIL line.
HUNG_TMP="$(mktemp -d -t wm-check-world-hung-XXXXXX)"
trap 'rm -rf "$HUNG_TMP"; rm -rf "$TMP_SCRATCH"' EXIT

HUNG_SCRIPT="$HUNG_TMP/hang.sh"
cat > "$HUNG_SCRIPT" <<'EOF'
#!/usr/bin/env bash
# Synchronous busy loop: the kind of hang node --test-timeout cannot interrupt.
while :; do :; done
EOF
chmod +x "$HUNG_SCRIPT"

limit_start_s=$(date +%s)
set +e
output="$(world_run_with_limit 2 "hang.sh" -- bash "$HUNG_SCRIPT" 2>&1)"
hung_rc=$?
set -e
limit_elapsed_s=$(( $(date +%s) - limit_start_s ))

if (( hung_rc != 124 )); then
  echo "FAIL: world_run_with_limit returned $hung_rc, expected 124 for a hung test" >&2
  fail=1
else
  echo "ok: world_run_with_limit returned 124 on expiry"
fi

if ! grep -qF "[test-time-limit] FAIL hang.sh exceeded 2s" <<< "$output"; then
  echo "FAIL: expected '[test-time-limit] FAIL hang.sh exceeded 2s' in stderr; got:" >&2
  printf '%s\n' "$output" >&2
  fail=1
else
  echo "ok: watchdog printed the FAIL line with the label and limit"
fi

if (( limit_elapsed_s > 10 )); then
  echo "FAIL: hung test took ${limit_elapsed_s}s to kill, expected <= 10s (2s limit + 1s grace + 7s CI-load buffer)" >&2
  fail=1
else
  echo "ok: hung test killed within $limit_elapsed_s s"
fi

# No descendant of the hung test should survive the watchdog.
if pgrep -f "$HUNG_SCRIPT" >/dev/null; then
  echo "FAIL: descendant of hung test still running: $(pgrep -af "$HUNG_SCRIPT")" >&2
  pkill -KILL -f "$HUNG_SCRIPT" 2>/dev/null || true
  fail=1
else
  echo "ok: no descendant of hung test remains"
fi

# ── 4. A passing test under the limit reports its own exit status.
set +e
world_run_with_limit 5 "pass.sh" -- bash -c 'exit 0' >/dev/null 2>&1
pass_rc=$?
set -e
if (( pass_rc != 0 )); then
  echo "FAIL: passing test returned $pass_rc, expected 0" >&2
  fail=1
else
  echo "ok: world_run_with_limit returns 0 on a passing test"
fi

# A failing-but-fast test reports its own non-zero status.
set +e
world_run_with_limit 5 "fail.sh" -- bash -c 'exit 7' >/dev/null 2>&1
fail_rc=$?
set -e
if (( fail_rc != 7 )); then
  echo "FAIL: failing test returned $fail_rc, expected 7" >&2
  fail=1
else
  echo "ok: world_run_with_limit propagates the child's exit status"
fi

exit "$fail"
