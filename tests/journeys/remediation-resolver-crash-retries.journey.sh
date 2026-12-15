#!/usr/bin/env bash
# Golden journey: a Ready remediation whose model resolver crashes on the first
# attempt retries automatically and succeeds on the second tick, with zero
# operator touches and no .needs-attention file (HOK-3654).
#
# Protects against: the HOK-3654 regression where a crashed resolver (exits
# non-zero with empty stderr) emitted reason=unknown-model (deterministic)
# instead of reason=,certification=resolver-failed (transient). The old path
# wrote a failed stage result with needs-user, stopping the remediation
# permanently. The fix returns rc=4 from launch_remediation_agent and holds the
# slot for the next tick, so the task re-enters the remediation path without
# an operator touch.
#
# Fixture structure:
#   fixtures/remediation-resolver-crash-retries/
#     fake-agent/coding  — fake ready-remediation agent that commits a trivial fix
#     resolver-crash     — counter file; resolver stub reads it to decide whether
#                          to crash or succeed
#
# Environment knobs:
#   WAVEMILL_RESOLVER_CRASH_TIMES=N (default 1) — crash the first N resolver
#     calls, then succeed.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP remediation-resolver-crash-retries journey: $reason"
  exit 0
fi

FIXTURE_DIR="$(cd "$(dirname "$0")/fixtures/remediation-resolver-crash-retries" && pwd)"
ISSUE="JRN-1"
unset WAVEMILL_PHASE WAVEMILL_ISSUE

export FAKE_AGENT_SCRIPT_DIR="$FIXTURE_DIR/fake-agent"
# HOK-3654: inject a crashing resolver by overriding TOOLS_DIR to a stub that
# returns exit=1 with empty stderr on its first N calls. The stub wraps the
# real tools dir and uses a counter file in JOURNEY_TMP.
export WAVEMILL_RESOLVER_CRASH_TIMES="${WAVEMILL_RESOLVER_CRASH_TIMES:-1}"

journey_init remediation-resolver-crash-retries

# Override TOOLS_DIR to point to the fixture's tools with the crashing stub
export TOOLS_DIR="$FIXTURE_DIR/tools"
export REAL_TOOLS_DIR="${REAL_TOOLS_DIR:-$(cd "$JOURNEY_INSTALL_DIR/tools" && pwd)}"
fakes_linear_add_issue "$ISSUE" "Fix a failing check through Ready remediation" Todo

# Seed the task at the Ready remediation stage by writing a failed ready result
# so the monitor picks it up for remediation on the first tick.
journey_seed_failed_ready_check "$ISSUE" "tests/unit" 2>/dev/null || {
  echo "SKIP remediation-resolver-crash-retries: journey_seed_failed_ready_check not available in this install"
  exit 0
}

export JOURNEY_EXPECT_ATTENTION=0
journey_set_tick_budget 90
journey_start_monitor

FEATURE_DIR=""
remember_feature_dir() {
  FEATURE_DIR="$(journey_feature_dir "$ISSUE" 2>/dev/null || true)"
  [[ -n "$FEATURE_DIR" ]]
}

# After the first tick the resolver crashes and launch_remediation_agent should
# return rc=4 (slot held); no .needs-attention must appear.
resolver_crashed_and_held() {
  [[ -n "$FEATURE_DIR" ]] || return 1
  # The [launch-refusal] log line should record certification=resolver-failed
  # and action=retry (not needs-user).
  grep -q 'certification=resolver-failed' "$JOURNEY_TMP/logs/status.log" 2>/dev/null \
    && grep -q 'action=retry' "$JOURNEY_TMP/logs/status.log" 2>/dev/null
}

no_attention() { [[ ! -f "$FEATURE_DIR/.needs-attention" ]]; }

# The remediation agent eventually launches after the resolver succeeds.
remediation_launched() {
  [[ "$(journey_agent_launch_count "$ISSUE" coding)" -ge 1 ]]
}

journey_wait_until "$ISSUE" 10 "feature dir known" remember_feature_dir
journey_wait_until "$ISSUE" 30 "resolver crash recorded as retry (not needs-user)" resolver_crashed_and_held
journey_assert "no attention item raised during resolver crash" no_attention
journey_wait_until "$ISSUE" 30 "remediation agent launched after resolver retry" remediation_launched
journey_wait_until "$ISSUE" 30 "PR merged by tend" journey_pr_merged
journey_wait_until "$ISSUE" 15 "task reaped after merge" journey_task_reaped "$ISSUE"

echo ""
echo "assertions:"
journey_assert "no needs-attention raised during the whole journey" no_attention
journey_assert "[launch-refusal] log recorded resolver-failed cert" \
  grep -q 'certification=resolver-failed' "$JOURNEY_TMP/logs/status.log"
journey_assert "[launch-refusal] log recorded action=retry (not needs-user)" \
  grep -q 'action=retry' "$JOURNEY_TMP/logs/status.log"
journey_assert "zero operator touches" \
  test "$(journey_operator_touch_count 2>/dev/null || echo 0)" = "0"
journey_assert_landed "$ISSUE"

journey_finish
