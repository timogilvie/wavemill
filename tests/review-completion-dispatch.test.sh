#!/usr/bin/env bash
# HOK-3690 regression coverage: decideReviewFinished drives review completion.
#
# Replays the HOK-3633 incident (2026-12-15): a CLI reviewer produced a ready
# tool iteration at head 56fb05d4, then idled. The disposition stamped the
# stage as "settled without a result" because the mill had no way to decide
# review was done without reading the agent-written --status completed
# (which HOK-3604 deleted). This test verifies the fix:
#
#   B1  settled + bound iteration at head → review_finished_decision returns
#       "completed"; fails on the pre-HOK-3690 code where the decider path
#       did not exist.
#   B2  not settled (agent still running) → "in-flight"; the decider must
#       not complete a review while the agent is live.
#   B3  settled + no iteration (the stage-failure-review path) → "no-usable-verdict".
#   B4  settled + iteration at a *different* head → "no-usable-verdict".
#
# The B1 fixture is the pre-stamp snapshot from the HOK-3633 incident;
# see tests/fixtures/incident-replay/real/hok3633-review-ready-verdict-stamped-failed/.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
TOOLS_DIR="$REPO_DIR/tools"
FIXTURE_DIR="$SCRIPT_DIR/fixtures/incident-replay/real/hok3633-review-ready-verdict-stamped-failed"

PASS=0
FAIL=0

pass() { echo "  PASS  $1"; PASS=$((PASS + 1)); }
fail() { echo "  FAIL  $1"; FAIL=$((FAIL + 1)); }

if ! command -v jq >/dev/null 2>&1; then
  echo "jq not available; skipping review-completion-dispatch tests" >&2
  exit 0
fi

if [[ ! -f "$FIXTURE_DIR/stage-result.json" ]]; then
  echo "FAIL: fixture stage-result.json missing at $FIXTURE_DIR" >&2
  exit 1
fi

decide_finished() {
  local state_dir="$1" head_sha="$2" settled_flag="${3:-}"
  local args=(decide-finished --state-dir "$state_dir" --head-sha "$head_sha")
  [[ "$settled_flag" != "--settled" ]] || args+=(--settled)
  node --experimental-strip-types --no-warnings "$TOOLS_DIR/review-gate-remediation-cli.ts" "${args[@]}"
}

TEST_TMP="$(mktemp -d)"
trap 'rm -rf "$TEST_TMP"' EXIT

# HOK-3633 head from the incident evidence.
INCIDENT_HEAD="56fb05d4b305a73e24835cb3b3bd26354b3c19d9"

echo "=== B1 — HOK-3633 replay: settled + bound iteration at head → completed ==="
state_dir="$TEST_TMP/b1"
mkdir -p "$state_dir"
cp "$FIXTURE_DIR/stage-result.json" "$state_dir/.review-result.json"
result="$(decide_finished "$state_dir" "$INCIDENT_HEAD" --settled 2>/dev/null)"
kind="$(jq -r '.kind // "missing"' <<<"$result")"
verdict="$(jq -r '.outcome.verdict // "missing"' <<<"$result")"
if [[ "$kind" == "completed" && "$verdict" == "ready" ]]; then
  pass "settled + bound iteration at incident head → completed with ready verdict"
else
  fail "settled + bound iteration at incident head (expected completed/ready, got $kind/$verdict)"
fi

echo ""
echo "=== B2 — not settled (agent live) → in-flight ==="
state_dir="$TEST_TMP/b2"
mkdir -p "$state_dir"
cp "$FIXTURE_DIR/stage-result.json" "$state_dir/.review-result.json"
result="$(decide_finished "$state_dir" "$INCIDENT_HEAD" 2>/dev/null)"
kind="$(jq -r '.kind // "missing"' <<<"$result")"
if [[ "$kind" == "in-flight" ]]; then
  pass "not settled → in-flight (live agent never completes early)"
else
  fail "not settled unexpectedly returned $kind (expected in-flight)"
fi

echo ""
echo "=== B3 — settled, no iteration at all → no-usable-verdict (stage-failure-review path) ==="
state_dir="$TEST_TMP/b3"
mkdir -p "$state_dir"
# Strip reviewIterations so there is no bound iteration.
jq 'del(.artifacts.reviewIterations)' "$FIXTURE_DIR/stage-result.json" > "$state_dir/.review-result.json"
result="$(decide_finished "$state_dir" "$INCIDENT_HEAD" --settled 2>/dev/null)"
kind="$(jq -r '.kind // "missing"' <<<"$result")"
if [[ "$kind" == "no-usable-verdict" ]]; then
  pass "settled + no iteration → no-usable-verdict (correctly routes to stage-failure-review)"
else
  fail "settled + no iteration returned $kind (expected no-usable-verdict)"
fi

echo ""
echo "=== B4 — settled, iteration at a different head → no-usable-verdict ==="
state_dir="$TEST_TMP/b4"
mkdir -p "$state_dir"
# Change the iteration's headSha so it no longer matches the current head.
OTHER_HEAD="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
jq '.artifacts.reviewIterations[0].headSha = "'"$OTHER_HEAD"'"' \
  "$FIXTURE_DIR/stage-result.json" > "$state_dir/.review-result.json"
result="$(decide_finished "$state_dir" "$INCIDENT_HEAD" --settled 2>/dev/null)"
kind="$(jq -r '.kind // "missing"' <<<"$result")"
if [[ "$kind" == "no-usable-verdict" ]]; then
  pass "settled + iteration at different head → no-usable-verdict"
else
  fail "settled + iteration at different head returned $kind (expected no-usable-verdict)"
fi

echo ""
echo "--- Results: $PASS passed, $FAIL failed ---"

if (( FAIL > 0 )); then
  exit 1
fi
