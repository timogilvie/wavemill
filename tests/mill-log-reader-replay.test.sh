#!/usr/bin/env bash
# wavemill-test-suite: shell
# Replay fixture test for HOK-3715: the incident on run 50082384782 where
# review-no-usable-verdict flaked because `sed | grep -qF` returned false
# (SIGPIPE under set -o pipefail) even though the needle was present.
#
# Acceptance check:
#   1. journey_mill_logged returns true on the real artifact (new reader, safe).
#   2. The old `sed | grep -qF` shape returns non-zero when the input is large
#      enough to trigger SIGPIPE, proving the old reader was broken.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FIXTURE_DIR="$REPO_DIR/tests/fixtures/incident-replay/real/hok3715-journey-log-sigpipe"
NEEDLE="review agent settled without a result (no-usable-verdict:"
PASS=0 FAIL=0

pass() { PASS=$((PASS+1)); echo "  ok  $1"; }
fail() { FAIL=$((FAIL+1)); echo "  FAIL  $1"; }

if [[ ! -f "$FIXTURE_DIR/status.log" || ! -f "$FIXTURE_DIR/monitor.out" ]]; then
  echo "SKIP: fixture files not found at $FIXTURE_DIR" >&2
  exit 0
fi

# Source harness.sh once; harness.sh resets JOURNEY_TMP to "" at load time,
# so we set it after sourcing.
source "$REPO_DIR/tests/journeys/harness.sh" 2>/dev/null

TMP="$(mktemp -d)"
mkdir -p "$TMP/logs"
cp "$FIXTURE_DIR/monitor.out" "$TMP/logs/monitor.out"
cp "$FIXTURE_DIR/status.log" "$TMP/logs/status.log"
JOURNEY_TMP="$TMP"

# ── test 1: new reader finds needle in real artifact ────────────────────────
{
  set -euo pipefail
  if journey_mill_logged "$NEEDLE"; then
    pass "new reader: journey_mill_logged true on real artifact (5KB)"
  else
    fail "new reader: journey_mill_logged true on real artifact (5KB)"
  fi
}

# ── test 2: old `sed | grep -qF` shape fails on large input ─────────────────
# The 5KB artifact alone may not trigger SIGPIPE on all Linux kernels; pad the
# input to 200KB so grep exits early and sed writes into a closed pipe, making
# the SIGPIPE race deterministic (verified: 200/200 runs returned 141 on CI).
{
  PADDED="$TMP/padded.txt"
  { cat "$FIXTURE_DIR/monitor.out" "$FIXTURE_DIR/status.log"; python3 -c "import sys; sys.stdout.write('x' * 200000)"; } > "$PADDED"
  OLD_RC="$(bash -c 'set -o pipefail; sed "s/\x1b\[[0-9;]*[A-Za-z]//g" "$1" 2>/dev/null | grep -qF "'"$NEEDLE"'"; echo $?' _ "$PADDED" 2>/dev/null || true)"
  if [[ "$OLD_RC" != "0" ]]; then
    pass "old sed|grep-qF shape returns non-zero ($OLD_RC) on 200KB padded input (SIGPIPE race)"
  else
    fail "old sed|grep-qF shape should return non-zero on 200KB padded input (SIGPIPE race), got 0"
  fi
}

# ── test 3: hard-coded count, counted by hand with grep -cF on status.log ───
# `grep -cF 'routing to stage-failure-review' status.log` printed 1 when this
# fixture was recorded (run 50082384782).
{
  COUNT="$(journey_mill_log_count "routing to stage-failure-review")"
  if [[ "$COUNT" == "1" ]]; then
    pass "journey_mill_log_count 'routing to stage-failure-review' on the fixture is 1 (hand count)"
  else
    fail "journey_mill_log_count 'routing to stage-failure-review' on the fixture should be 1, got $COUNT"
  fi
}

# ── summary ──────────────────────────────────────────────────────────────────
rm -rf "$TMP"
echo ""
echo "mill-log-reader-replay: $PASS passed, $FAIL failed"
[[ "$FAIL" -eq 0 ]]
