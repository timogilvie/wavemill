#!/usr/bin/env bash
# wavemill-test-suite: shell
# Tests for the journey_mill_log / journey_mill_logged / journey_mill_log_count /
# journey_mill_log_line / journey_mill_not_logged primitives added in HOK-3715.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PASS=0 FAIL=0

pass() { PASS=$((PASS+1)); echo "  ok  $1"; }
fail() { FAIL=$((FAIL+1)); echo "  FAIL  $1"; }

# Source harness.sh once; harness.sh resets JOURNEY_TMP to "" at load time,
# so we set it per-test after sourcing.
source "$REPO_DIR/tests/journeys/harness.sh" 2>/dev/null

setup_tmp() {
  local tmp; tmp="$(mktemp -d)"
  mkdir -p "$tmp/logs"
  printf '%s\n' "$tmp"
}

# ── test 1: status.log present and matches ──────────────────────────────────
{
  TMP="$(setup_tmp)"
  printf 'hello world\n' > "$TMP/logs/status.log"
  JOURNEY_TMP="$TMP"
  set -euo pipefail
  if journey_mill_logged "hello world"; then pass "status.log present, needle found → true"; else fail "status.log present, needle found → true"; fi
  CNT="$(journey_mill_log_count "hello world")"
  if [[ "$CNT" -ge 1 ]]; then pass "status.log count ≥ 1"; else fail "status.log count ≥ 1 (got $CNT)"; fi
  rm -rf "$TMP"
}

# ── test 2: status.log absent/empty → fallback to monitor.out ───────────────
{
  TMP="$(setup_tmp)"
  printf 'fallback line\n' > "$TMP/logs/monitor.out"
  JOURNEY_TMP="$TMP"
  set -euo pipefail
  if journey_mill_logged "fallback line"; then pass "monitor.out fallback when status.log empty → true"; else fail "monitor.out fallback when status.log empty → true"; fi
  rm -rf "$TMP"
}

# ── test 3: neither file matches → false / count 0 ──────────────────────────
{
  TMP="$(setup_tmp)"
  printf 'other content\n' > "$TMP/logs/status.log"
  JOURNEY_TMP="$TMP"
  set -euo pipefail
  if journey_mill_not_logged "needle not here"; then pass "needle absent → not_logged true"; else fail "needle absent → not_logged true"; fi
  CNT="$(journey_mill_log_count "needle not here")"
  if [[ "$CNT" == "0" ]]; then pass "needle absent → count 0"; else fail "needle absent → count 0 (got $CNT)"; fi
  rm -rf "$TMP"
}

# ── test 4: ANSI escape sequences are stripped before matching ───────────────
{
  TMP="$(setup_tmp)"
  # Write a line with ANSI color around the needle
  printf '\x1b[1;32mhello\x1b[0m world\n' > "$TMP/logs/status.log"
  JOURNEY_TMP="$TMP"
  set -euo pipefail
  if journey_mill_logged "hello world"; then pass "ANSI sequences stripped before match"; else fail "ANSI sequences stripped before match"; fi
  rm -rf "$TMP"
}

# ── test 5: needle past the first 4 KB (the SIGPIPE edge case) ──────────────
{
  TMP="$(setup_tmp)"
  # Write 6000 bytes of padding, then the needle, so it lies past 4 KB
  python3 -c "
import sys
sys.stdout.write('x' * 6000 + '\n')
sys.stdout.write('deep needle line\n')
" > "$TMP/logs/status.log"
  JOURNEY_TMP="$TMP"
  set -euo pipefail
  if journey_mill_logged "deep needle line"; then pass "needle past 4KB found (no SIGPIPE race)"; else fail "needle past 4KB found (no SIGPIPE race)"; fi
  rm -rf "$TMP"
}

# ── test 6: mill_log_count counts multiple occurrences ──────────────────────
{
  TMP="$(setup_tmp)"
  printf 'match\nmatch\nno\nmatch\n' > "$TMP/logs/status.log"
  JOURNEY_TMP="$TMP"
  set -euo pipefail
  CNT="$(journey_mill_log_count "match")"
  if [[ "$CNT" == "3" ]]; then pass "log_count returns 3 for 3 occurrences"; else fail "log_count returns 3 for 3 occurrences (got $CNT)"; fi
  rm -rf "$TMP"
}

# ── test 7: mill_log_line returns 1-indexed line number ─────────────────────
{
  TMP="$(setup_tmp)"
  printf 'line 1\nline 2\nneedle here\nline 4\n' > "$TMP/logs/status.log"
  JOURNEY_TMP="$TMP"
  set -euo pipefail
  LN="$(journey_mill_log_line "needle here")"
  if [[ "$LN" == "3" ]]; then pass "log_line returns 3 for needle on line 3"; else fail "log_line returns 3 for needle on line 3 (got $LN)"; fi
  rm -rf "$TMP"
}

# ── test 8: mill_log_line returns empty when absent ─────────────────────────
{
  TMP="$(setup_tmp)"
  printf 'line 1\nline 2\n' > "$TMP/logs/status.log"
  JOURNEY_TMP="$TMP"
  set -euo pipefail
  LN="$(journey_mill_log_line "absent needle")"
  if [[ -z "$LN" ]]; then pass "log_line returns empty when absent"; else fail "log_line returns empty when absent (got $LN)"; fi
  rm -rf "$TMP"
}

# ── test 9: safe under set -euo pipefail throughout ─────────────────────────
{
  TMP="$(setup_tmp)"
  printf 'safe content\n' > "$TMP/logs/status.log"
  JOURNEY_TMP="$TMP"
  set -euo pipefail
  journey_mill_log > /dev/null
  journey_mill_logged "safe content"
  journey_mill_not_logged "absent"
  journey_mill_log_count "safe" > /dev/null
  journey_mill_log_line "safe" > /dev/null
  pass "all reader functions safe under set -euo pipefail"
  rm -rf "$TMP"
}

# ── empty needle is a usage error, never a silent pass ──────────────────────
{
  TMP="$(mktemp -d)"
  mkdir -p "$TMP/logs"
  printf 'some line\n' > "$TMP/logs/status.log"
  JOURNEY_TMP="$TMP"
  rc=0; err="$(journey_mill_logged "" 2>&1 >/dev/null)" || rc=$?
  if [[ "$rc" -eq 2 && "$err" == *"empty needle"* ]]; then pass "journey_mill_logged '' → exit 2 with 'empty needle'"; else fail "journey_mill_logged '' → exit 2 with 'empty needle' (rc=$rc err=$err)"; fi
  rc=0; err="$(journey_mill_log_count 2>&1 >/dev/null)" || rc=$?
  if [[ "$rc" -eq 2 && "$err" == *"empty needle"* ]]; then pass "journey_mill_log_count (no arg) → exit 2 with 'empty needle'"; else fail "journey_mill_log_count (no arg) → exit 2 with 'empty needle' (rc=$rc err=$err)"; fi
  rc=0; journey_mill_not_logged "" 2>/dev/null || rc=$?
  if [[ "$rc" -eq 2 ]]; then pass "journey_mill_not_logged '' passes the usage error through (exit 2)"; else fail "journey_mill_not_logged '' passes the usage error through (rc=$rc)"; fi
  rm -rf "$TMP"
}

# ── summary ──────────────────────────────────────────────────────────────────
echo ""
echo "mill-log-reader: $PASS passed, $FAIL failed"
[[ "$FAIL" -eq 0 ]]
