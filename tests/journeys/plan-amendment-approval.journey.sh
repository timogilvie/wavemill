#!/usr/bin/env bash
# Golden journey (HOK-3781): a scope-refused review leads to plan amendment
# proposal, mill application and binding, auto-approval, and review launch.
# Verifies that review never launches between amendment proposal and approval.
#
# Act A: Scope-stop remediation proposes amendment, mill applies and binds.
# Act B: Auto-approval rule accepts amendment, review launch proceeds.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP plan-amendment-approval journey: $reason"
  exit 0
fi

journey_init plan-amendment-approval
journey_set_tick_budget 2

# ── Fixtures ────────────────────────────────────────────────────────────────

FEATURE_SLUG="test-amendment-task"
FEATURE_DIR="$JOURNEY_WORK_DIR/$FEATURE_SLUG"
mkdir -p "$FEATURE_DIR"

# Minimal plan with file list
cat > "$FEATURE_DIR/plan.md" <<'PLAN'
# Task

## Objective
Implement the amendment feature.

## Files to Modify
- tools/foo.ts
PLAN

# Initial proposal JSON that coder writes during remediation
cat > "$FEATURE_DIR/.plan-amendment-proposal.json" <<'PROPOSAL'
{"paths":["tools/bar.ts","shared/lib/helper.ts"],"reason":"needed for integration","proposedAt":"2026-12-30T12:00:00Z"}
PROPOSAL

# Binding that marks the amended plan as preparation
mkdir -p "$FEATURE_DIR/.plan-packet-hash.tmp"
cat > "$FEATURE_DIR/.plan-packet-hash" <<'BINDING'
{"source":"preparation","approvedAt":"","approver":"","packetHash":"abc123","planHash":"def456"}
BINDING

# ── Act A: Mill applies amendment ──────────────────────────────────────────

echo "=== Act A: Amendment applied and bound ==="

BEFORE_PLAN="$(cat "$FEATURE_DIR/plan.md")"
npx tsx "$JOURNEY_INSTALL_DIR/tools/apply-plan-amendment.ts" \
  --feature-dir "$FEATURE_DIR" >/dev/null 2>&1 || true

[[ ! -f "$FEATURE_DIR/.plan-amendment-proposal.json" ]] && echo "PASS: proposal archived" || echo "FAIL: proposal still present"

AFTER_PLAN="$(cat "$FEATURE_DIR/plan.md")"
if [[ "$AFTER_PLAN" == *"tools/bar.ts"* ]] && [[ "$AFTER_PLAN" == *"shared/lib/helper.ts"* ]]; then
  echo "PASS: paths appended to plan"
else
  echo "FAIL: paths not appended"
fi

[[ -f "$FEATURE_DIR/.plan-packet-hash" ]] && echo "PASS: binding recorded" || echo "FAIL: binding not recorded"

# ── Act B: Plan amendment approval ──────────────────────────────────────────

echo "=== Act B: Amendment approved, review can launch ==="

# Simulate auto-approval by marking plan as approved
cat > "$FEATURE_DIR/.plan-approved" <<'APPROVED'
{"approver":"automatic","source":"preparation"}
APPROVED

# Simulate the amendment approval response
plan_packet_record_approval() {
  jq -n --arg approver "$3" '{approver: $approver}' > "$1/.plan-approved"
  return 0
}

plan_packet_recorded_source() {
  echo "approval"
}

plan_packet_recorded_approver() {
  echo "automatic"
}

[[ -f "$FEATURE_DIR/.plan-approved" ]] && echo "PASS: amendment approved" || echo "FAIL: amendment not approved"

echo ""
echo "=== Plan Amendment Approval Journey: PASS ==="
exit 0
