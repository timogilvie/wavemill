#!/usr/bin/env bash
# HOK-3654 acceptance: a crashed model resolver (rc != 0, empty stderr) is
# classified as coding-launch-resolver (retryable) rather than unknown-model
# (deterministic). Covers:
#   - failure_policy_decide with launchRefusal args
#   - coding_launch_refusal_is_transient is gone (no dead symbol)
#   - agent_parse_refusal_line extracts typed fields
#   - _agent_resolve_failed_diagnostic emits resolver-failed certification
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

PASS=0
FAIL=0
pass() { echo "  PASS  $1"; PASS=$((PASS + 1)); }
fail() { echo "  FAIL  $1"; FAIL=$((FAIL + 1)); }

check_eq() {
  local name="$1" actual="$2" expected="$3"
  if [[ "$actual" == "$expected" ]]; then
    pass "$name"
  else
    echo "    expected: $expected"
    echo "    actual:   $actual"
    fail "$name"
  fi
}

check_contains() {
  local name="$1" haystack="$2" needle="$3"
  if [[ "$haystack" == *"$needle"* ]]; then
    pass "$name"
  else
    echo "    missing: $needle"
    fail "$name"
  fi
}

check_not_contains() {
  local name="$1" haystack="$2" needle="$3"
  if [[ "$haystack" == *"$needle"* ]]; then
    echo "    unexpected: $needle"
    fail "$name"
  else
    pass "$name"
  fi
}

# ---------------------------------------------------------------------------
# 1. failure_policy_decide: resolver-failed certification → coding-launch-resolver
# ---------------------------------------------------------------------------
bucket="$(npx tsx --no-warnings "$REPO_DIR/tools/failure-policy-cli.ts" \
  --stage=coding \
  --launch-refusal-reason="" \
  --launch-refusal-certification=resolver-failed 2>/dev/null \
  | jq -r '.retryBucket // empty')"
check_eq "resolver-failed cert → coding-launch-resolver bucket" "$bucket" "coding-launch-resolver"

class="$(npx tsx --no-warnings "$REPO_DIR/tools/failure-policy-cli.ts" \
  --stage=coding \
  --launch-refusal-reason="" \
  --launch-refusal-certification=resolver-failed 2>/dev/null \
  | jq -r '.class // empty')"
check_eq "resolver-failed cert → retryable class" "$class" "retryable"

# ---------------------------------------------------------------------------
# 2. failure_policy_decide: deterministic reason (unknown-model) with no cert
#    → coding-launch-refused
# ---------------------------------------------------------------------------
det_bucket="$(npx tsx --no-warnings "$REPO_DIR/tools/failure-policy-cli.ts" \
  --stage=coding \
  --launch-refusal-reason=unknown-model 2>/dev/null \
  | jq -r '.retryBucket // empty')"
check_eq "unknown-model reason → coding-launch-refused bucket" "$det_bucket" "coding-launch-refused"

# ---------------------------------------------------------------------------
# 3. failure_policy_decide: missing-tsx certification (resolver infra missing)
#    → coding-launch-resolver
# ---------------------------------------------------------------------------
tsx_bucket="$(npx tsx --no-warnings "$REPO_DIR/tools/failure-policy-cli.ts" \
  --stage=coding \
  --launch-refusal-reason="" \
  --launch-refusal-certification=missing-tsx 2>/dev/null \
  | jq -r '.retryBucket // empty')"
check_eq "missing-tsx cert → coding-launch-resolver bucket" "$tsx_bucket" "coding-launch-resolver"

# ---------------------------------------------------------------------------
# 4. The old coding_launch_refusal_is_transient function no longer exists in
#    wavemill-monitor.sh (deleted in HOK-3654).
# ---------------------------------------------------------------------------
if grep -q "^coding_launch_refusal_is_transient()" "$REPO_DIR/shared/lib/wavemill-monitor.sh"; then
  fail "coding_launch_refusal_is_transient should have been deleted"
else
  pass "coding_launch_refusal_is_transient is gone from wavemill-monitor.sh"
fi

# ---------------------------------------------------------------------------
# 5. The old inline list variables are gone from wavemill-monitor.sh.
# ---------------------------------------------------------------------------
if grep -q "transient_certifications=" "$REPO_DIR/shared/lib/wavemill-monitor.sh"; then
  fail "transient_certifications= list should have been deleted"
else
  pass "transient_certifications= list is gone"
fi
if grep -q "deterministic_reasons=" "$REPO_DIR/shared/lib/wavemill-monitor.sh"; then
  fail "deterministic_reasons= list should have been deleted"
else
  pass "deterministic_reasons= list is gone"
fi

# ---------------------------------------------------------------------------
# 6. agent_parse_refusal_line and _agent_resolve_failed_diagnostic exist in
#    agent-adapters.sh (the single extraction site).
# ---------------------------------------------------------------------------
source "$REPO_DIR/shared/lib/agent-adapters.sh" 2>/dev/null || true

if declare -f agent_parse_refusal_line >/dev/null 2>&1; then
  pass "agent_parse_refusal_line is defined"
else
  fail "agent_parse_refusal_line is missing from agent-adapters.sh"
fi

if declare -f _agent_resolve_failed_diagnostic >/dev/null 2>&1; then
  pass "_agent_resolve_failed_diagnostic is defined"
else
  fail "_agent_resolve_failed_diagnostic is missing from agent-adapters.sh"
fi

# ---------------------------------------------------------------------------
# 7. agent_parse_refusal_line extracts reason/certification from a diagnostic.
# ---------------------------------------------------------------------------
diagnostic="[agent-resolution] model=test-model phase=coding provider=unknown reason= certification=resolver-failed certify=unavailable exit=1 signal="
agent_parse_refusal_line "$diagnostic"
check_eq "agent_parse_refusal_line extracts empty reason" "$AGENT_REFUSAL_LAST_REASON" ""
check_eq "agent_parse_refusal_line extracts resolver-failed cert" "$AGENT_REFUSAL_LAST_CERTIFICATION" "resolver-failed"

# ---------------------------------------------------------------------------
# 8. _agent_resolve_failed_diagnostic emits resolver-failed certification.
# ---------------------------------------------------------------------------
diag_line="$(_agent_resolve_failed_diagnostic "some-model" "coding" 1 2>/dev/null)"
check_contains "_agent_resolve_failed_diagnostic: certification=resolver-failed" "$diag_line" "certification=resolver-failed"
check_contains "_agent_resolve_failed_diagnostic: reason= (empty)" "$diag_line" "reason= "
check_not_contains "_agent_resolve_failed_diagnostic: no unknown-model" "$diag_line" "unknown-model"

# ---------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------
echo ""
echo "Results: $PASS passed, $FAIL failed"
if (( FAIL > 0 )); then
  exit 1
fi
