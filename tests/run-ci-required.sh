#!/usr/bin/env bash
#
# Run the CI-required suite locally (pre-publish CI check, HOK-3787).
#
# Used by tools/publish-stage-head.ts to verify a remediation head before
# pushing it. Runs the same jobs the CI "Shell and Unit Tests" required check
# aggregates, in series.
#
# Options:
#   --timeout-seconds N   Kill the whole run if it exceeds N seconds (exit 2).
#
# Env:
#   WAVEMILL_RUN_RELATED_FAKE_RUNNER
#     When set, prints "[FAKE] <suite>" for each suite and exits 0 without
#     running anything (same convention as run-related.sh).
#
#   WAVEMILL_PRE_PUBLISH_CI_CHECK_RESULT (HOK-3787, test-only)
#     fail:<names>  — immediately exits 1 and prints the named failures as JSON
#                     (e.g. fail:unit-shard-2,shell-shard-1). Used by the
#                     golden journey to exercise the refused-publish path without
#                     running the full suite.
#     pass or absent — runs normally.
#
#   WAVEMILL_PRE_PUBLISH_CI_CHECK_RESULT_FILE (HOK-3787, test-only)
#     Path to a file whose first line is consumed as WAVEMILL_PRE_PUBLISH_CI_CHECK_RESULT
#     and then deleted (one-shot). Lets a golden journey fail the first check
#     and pass the second without changing an env var mid-journey.
#
# Output (one JSON line to stdout):
#   Pass:    {"ok":true,"failures":[]}
#   Failure: {"ok":false,"failures":["<suite-name>",...]}
#   Timeout: {"ok":false,"timeout":true,"failures":[]}
#
# Exit codes:
#   0  all suites passed
#   1  one or more suites failed
#   2  timed out (deferred to CI — not a local failure)
#

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

TIMEOUT_SECONDS=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --timeout-seconds)
      shift
      [[ $# -gt 0 && "$1" =~ ^[0-9]+$ ]] && (( $1 > 0 )) || \
        { echo "run-ci-required.sh: --timeout-seconds requires a positive integer" >&2; exit 2; }
      TIMEOUT_SECONDS="$1"
      shift
      ;;
    --timeout-seconds=*)
      TIMEOUT_SECONDS="${1#--timeout-seconds=}"
      shift
      ;;
    *) echo "run-ci-required.sh: unknown argument: $1" >&2; exit 2 ;;
  esac
done

# ── Test-only override: WAVEMILL_PRE_PUBLISH_CI_CHECK_RESULT ─────────────────
# File-based one-shot override: the file is read and deleted on first use so
# subsequent calls fall through to the fake runner. Used by golden journeys that
# need exactly one pre-publish check failure before the fix head is pushed.
if [[ -n "${WAVEMILL_PRE_PUBLISH_CI_CHECK_RESULT_FILE:-}" && \
      -f "$WAVEMILL_PRE_PUBLISH_CI_CHECK_RESULT_FILE" ]]; then
  WAVEMILL_PRE_PUBLISH_CI_CHECK_RESULT="$(cat "$WAVEMILL_PRE_PUBLISH_CI_CHECK_RESULT_FILE")"
  rm -f "$WAVEMILL_PRE_PUBLISH_CI_CHECK_RESULT_FILE"
fi
if [[ -n "${WAVEMILL_PRE_PUBLISH_CI_CHECK_RESULT:-}" && \
      "${WAVEMILL_PRE_PUBLISH_CI_CHECK_RESULT:-}" != "pass" ]]; then
  val="${WAVEMILL_PRE_PUBLISH_CI_CHECK_RESULT}"
  if [[ "$val" == fail:* ]]; then
    names="${val#fail:}"
    # Build JSON array from comma-separated names.
    json_arr="$(printf '%s' "$names" | python3 -c 'import json,sys; names=[n.strip() for n in sys.stdin.read().split(",") if n.strip()]; print(json.dumps(names))')"
    printf '{"ok":false,"failures":%s}\n' "$json_arr"
    exit 1
  fi
fi

# ── Fake runner (measurement / journey fake) ─────────────────────────────────
if [[ -n "${WAVEMILL_RUN_RELATED_FAKE_RUNNER:-}" ]]; then
  for suite in preflight unit shell custom; do
    echo "[FAKE] $suite"
  done
  printf '{"ok":true,"failures":[]}\n'
  exit 0
fi

# ── Timeout scaffolding ───────────────────────────────────────────────────────
# Start a background timer that sends SIGTERM to this process group after N
# seconds. We use a subshell + sleep + kill to avoid requiring the `timeout`
# command (not universally available).
TIMED_OUT=0
TIMER_PID=""

if (( TIMEOUT_SECONDS > 0 )); then
  ( sleep "$TIMEOUT_SECONDS" && kill -TERM "-$$" 2>/dev/null ) &
  TIMER_PID=$!
fi

cleanup_timer() {
  if [[ -n "$TIMER_PID" ]]; then
    kill "$TIMER_PID" 2>/dev/null || true
    wait "$TIMER_PID" 2>/dev/null || true
    TIMER_PID=""
  fi
}

handle_timeout() {
  TIMED_OUT=1
  cleanup_timer
}

trap 'handle_timeout' TERM

# ── Run each suite ────────────────────────────────────────────────────────────
FAILURES=()
SUITE_RC=0

run_suite() {
  local name="$1"; shift
  local rc=0
  printf '[ci-required] running %s\n' "$name"
  (cd "$REPO_ROOT" && "$@") || rc=$?
  if (( rc != 0 )); then
    printf '[ci-required] FAIL: %s (exit %d)\n' "$name" "$rc"
    FAILURES+=("$name")
  else
    printf '[ci-required] pass: %s\n' "$name"
  fi
}

set +e
run_suite "preflight"  npm run test:preflight
(( TIMED_OUT )) && { cleanup_timer; printf '{"ok":false,"timeout":true,"failures":[]}\n'; exit 2; } || true
run_suite "unit"       bash tests/run-unit-tests.sh
(( TIMED_OUT )) && { cleanup_timer; printf '{"ok":false,"timeout":true,"failures":[]}\n'; exit 2; } || true
run_suite "shell"      bash tests/run-shell-suite.sh
(( TIMED_OUT )) && { cleanup_timer; printf '{"ok":false,"timeout":true,"failures":[]}\n'; exit 2; } || true
run_suite "custom"     bash tests/run-custom-tests.sh
(( TIMED_OUT )) && { cleanup_timer; printf '{"ok":false,"timeout":true,"failures":[]}\n'; exit 2; } || true
set -e

cleanup_timer

# ── Emit result JSON ──────────────────────────────────────────────────────────
if [[ ${#FAILURES[@]} -eq 0 ]]; then
  printf '{"ok":true,"failures":[]}\n'
  exit 0
else
  json_arr="$(printf '%s\n' "${FAILURES[@]}" | python3 -c 'import json,sys; names=[l.strip() for l in sys.readlines() if l.strip()]; print(json.dumps(names))')"
  printf '{"ok":false,"failures":%s}\n' "$json_arr"
  exit 1
fi
