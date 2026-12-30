#!/usr/bin/env bash
# Golden journey (HOK-3781): a scope refusal proposes a plan amendment, and
# review never launches between the proposal and its acceptance through the
# existing approval rule.
#
# Protects the HOK-3692 incident class: the old scope-refusal advice ("add
# the path to plan.md yourself") voided the plan's approval silently, and
# nothing stopped review from launching against the now-ungoverned task in
# between. The fix threads every amendment through plan_amendment_process
# (shared/lib/wavemill-monitor.sh), which gates every launch_review_at_head
# call (HOK-3679, the one seam every review launch already uses).
#
# Act A: the fake coder's proposal (T1) is applied and bound, but the fake
#   approval rule keeps declining — review stays held across repeated polls,
#   and the mill log carries [review-hold] reason=plan-amendment-pending.
# Act B: the rule accepts once a gate file appears (T2 > T1) — the amendment
#   is recorded as approved and the held review launches exactly once.
#
# Drives the REAL plan_amendment_process / maybe_auto_approve_plan_amendment
# / launch_review_at_head, extracted from wavemill-monitor.sh without its
# tmux main loop (same technique as
# tests/journeys/dependency-install-drift.journey.sh), against the REAL
# plan-packet-binding.sh primitives and real feature-dir artifacts.
# review_launch_needed and the plan-amendment tool launchers are faked: the
# functions under test are the amendment gate itself, not the review-ready
# decision or the TypeScript tools (covered in shared/lib/plan-amendment.test.ts
# and tests/plan-amendment-gate.test.sh).
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP plan-amendment-approval journey: $reason"
  exit 0
fi

journey_init plan-amendment-approval
journey_set_tick_budget 1

LIB_DIR="$JOURNEY_INSTALL_DIR/shared/lib"

# Extract the monitor's plan-amendment functions without sourcing the whole
# monitor script (which ends in an unguarded `source "$1"` + the live tmux
# loop). Same technique as tests/journeys/dependency-install-drift.journey.sh.
extract_function() {
  local source_file="$1" function_name="$2"
  awk -v name="$function_name" '
    function brace_delta(line, stripped, opens, closes) {
      stripped = line
      gsub(/"([^"\\]|\\.)*"/, "\"\"", stripped)
      gsub(/\047([^\047\\]|\\.)*\047/, "\047\047", stripped)
      opens = gsub(/\{/, "{", stripped)
      closes = gsub(/\}/, "}", stripped)
      return opens - closes
    }
    $0 ~ "^" name "\\(\\)[[:space:]]*\\{" { capture = 1; depth = 0 }
    capture {
      print
      depth += brace_delta($0)
      if (depth == 0) exit
    }
  ' "$source_file"
}

FUNCS_FILE="$JOURNEY_TMP/plan-amendment-functions.sh"
: > "$FUNCS_FILE"
for fn in plan_amendment_process maybe_auto_approve_plan_amendment launch_review_at_head; do
  extract_function "$LIB_DIR/wavemill-monitor.sh" "$fn" >> "$FUNCS_FILE"
  printf '\n' >> "$FUNCS_FILE"
done

# shellcheck source=../../shared/lib/wavemill-common.sh
source "$LIB_DIR/wavemill-common.sh"
# shellcheck source=../../shared/lib/plan-packet-binding.sh
source "$LIB_DIR/plan-packet-binding.sh"
# shellcheck source=/dev/null
source "$FUNCS_FILE"

# ── Fakes ────────────────────────────────────────────────────────────────

MILL_LOG=""
log() { :; }
log_warn() { MILL_LOG+="$*"$'\n'; }

ATTENTION_LOG=""
set_window_attention_state() { ATTENTION_LOG+="$2"$'\n'; return 0; }

FEATURE_DIR="$JOURNEY_TMP/feature"
mkdir -p "$FEATURE_DIR"

GATE_FILE="$JOURNEY_TMP/approval-gate"
rm -f "$GATE_FILE"

export PLAN_AUTO_APPROVAL_TIMEOUT_SECONDS=5

# Stands in for apply-plan-amendment.ts (applyPlanAmendment is unit-tested on
# its own in shared/lib/plan-amendment.test.ts) and plan-auto-approval.ts.
# The approval rule declines until the operator-controlled gate file exists.
wavemill_run_tool() {
  case "$1" in
    *apply-plan-amendment.ts)
      rm -f "$FEATURE_DIR/.plan-amendment-proposal.json"
      printf '%s\n' '{"applied":true,"paths":["shared/lib/monitor-async-jobs.sh","tools/apply-consolidation-labels.sh"],"reason":"review scope refusal: files the task needs (HOK-3692 replay)"}'
      ;;
    *plan-auto-approval.ts)
      if [[ -f "$GATE_FILE" ]]; then
        printf '%s\n' '{"approve":true,"rule":{"id":"low-risk-amendment"}}'
      else
        printf '%s\n' '{"approve":false,"reason":"awaiting operator gate"}'
      fi
      ;;
    *) return 1 ;;
  esac
}

# review_launch_needed (HOK-3679) is a separate decision not under test here;
# stub it to always say a launch is needed so every tick that is NOT held by
# plan_amendment_process reaches the launch command.
review_launch_needed() { printf 'no-verdict\n'; return 0; }

REVIEW_LAUNCH_COUNT=0
count_launch() { REVIEW_LAUNCH_COUNT=$((REVIEW_LAUNCH_COUNT + 1)); }

# A real git worktree so launch_review_at_head can resolve a real HEAD.
WT_DIR="$JOURNEY_TMP/wt"
git init -q "$WT_DIR"
git -C "$WT_DIR" -c user.email=t@t.test -c user.name=t commit -q --allow-empty -m init

WIN="test-win"
tick() { launch_review_at_head "test-issue" "$FEATURE_DIR" "$WT_DIR" count_launch || true; }

# ── Setup: an approved plan, bound to its packet (the state scope refusal
# remediation starts from) ─────────────────────────────────────────────────

cat > "$FEATURE_DIR/plan.md" <<'PLAN'
# Task

## Objective
Replay HOK-3692: a scope refusal for files the task needs.

## Files to Modify
- CLAUDE.md
PLAN
cat > "$FEATURE_DIR/task-packet.md" <<'PACKET'
# Task packet

Replay HOK-3692.
PACKET

# ── Act A (T1): the fake coder proposes the amendment; review stays held ──

cat > "$FEATURE_DIR/.plan-amendment-proposal.json" <<'PROPOSAL'
{"paths":["shared/lib/monitor-async-jobs.sh","tools/apply-consolidation-labels.sh"],"reason":"review scope refusal: files the task needs (HOK-3692 replay)","proposedAt":"2026-12-27T19:05:00Z"}
PROPOSAL

tick
journey_assert "T1 tick: proposal applied and bound, but held (auto-approval declines)" \
  test "$REVIEW_LAUNCH_COUNT" -eq 0
journey_assert "T1 tick: binding recorded as preparation, unapproved" \
  bash -c '[[ "$(jq -r ".source" "$1")" == preparation && "$(jq -r ".approvedAt // \"\"" "$1")" == "" ]]' \
    _ "$FEATURE_DIR/.plan-packet-hash"
journey_assert "T1 tick: [review-hold] reason=plan-amendment-pending is logged" \
  bash -c '[[ "$1" == *"[review-hold] issue=test-issue reason=plan-amendment-pending"* ]]' _ "$MILL_LOG"
journey_assert "T1 tick: operator attention is needs-user" \
  bash -c '[[ "$1" == *needs-user* ]]' _ "$ATTENTION_LOG"

# Repeated polling while the rule keeps declining: no launch ever escapes.
tick
tick
journey_assert "zero review launches while the amendment is pending (polled 3 times)" \
  test "$REVIEW_LAUNCH_COUNT" -eq 0

# ── Act B (T2 > T1): the fake approval rule accepts; the held review
# launches exactly once at the accepted head ───────────────────────────────

touch "$GATE_FILE"
tick
journey_assert "T2 tick: exactly one review launch at the accepted head" \
  test "$REVIEW_LAUNCH_COUNT" -eq 1
journey_assert "T2 tick: binding recorded as approved (automatic)" \
  bash -c '[[ "$(jq -r .approver "$1")" == automatic ]]' _ "$FEATURE_DIR/.plan-packet-hash"

journey_finish
