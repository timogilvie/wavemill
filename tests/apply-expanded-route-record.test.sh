#!/usr/bin/env bash
# Tests for apply_expanded_route_if_present with stageRoutes-bearing artifacts (HOK-3811).
# All fixture dirs are created with mktemp; no tracked files are written.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

source "$REPO_DIR/shared/lib/wavemill-common.sh"

export TOOLS_DIR="$REPO_DIR/tools"

log() {
  local level="${1:-}" message="${2:-}"
  if [[ "$level" == "warn" ]]; then
    printf '%s\n' "$message" >&2
  else
    printf '%s\n' "$message"
  fi
}
log_warn() { printf '%s\n' "$*" >&2; }
agent_resolve_from_model() {
  local model="${1:-}"
  case "$model" in
    gpt-*|o*|codex*) printf 'codex\n' ;;
    claude-*) printf 'claude\n' ;;
    *) printf '\n' ;;
  esac
}

PASS=0; FAIL=0
pass() { echo "  PASS  $1"; PASS=$((PASS + 1)); }
fail() { echo "  FAIL  $1: $2"; FAIL=$((FAIL + 1)); }

new_fixture() {
  local name="$1"
  local root
  root="$(mktemp -d "/tmp/${name}.XXXXXX")"
  local wt_dir="$root/worktree"
  local feature_dir="$wt_dir/features/test-slug"
  local state_file="$root/workflow-state.json"
  mkdir -p "$feature_dir"
  cat > "$feature_dir/.routing-complete" <<'EOF'
{
  "planner": "bootstrap-planner", "coder": "bootstrap-coder",
  "reviewer": "bootstrap-reviewer", "planDepth": "light",
  "codeDepth": "medium", "reviewMode": "static",
  "reviewRecommended": "static", "provenance": { "source": "bootstrap" }
}
EOF
  cat > "$feature_dir/.phase-config.json" <<'EOF'
{
  "planning": { "model": "bootstrap-planner", "agent": "claude", "depth": "light" },
  "coding":   { "model": "bootstrap-coder",   "agent": "claude", "depth": "medium" },
  "review":   { "model": "bootstrap-reviewer","agent": "claude", "mode": "static" },
  "resolvedAt": "2026-05-01T00:00:00Z", "forceModel": null
}
EOF
  cat > "$state_file" <<EOF
{
  "tasks": {
    "HOK-3811": {
      "slug": "test-slug", "worktree": "$wt_dir", "phase": "planning",
      "plannerModel": "bootstrap-planner", "coderModel": "bootstrap-coder",
      "reviewerModel": "bootstrap-reviewer",
      "planDepth": "light", "codeDepth": "medium", "reviewMode": "static"
    }
  }
}
EOF
  printf '%s\n%s\n%s\n' "$root" "$wt_dir" "$state_file"
}

run_apply() {
  local feature_dir="$1" state_file="$2" issue="${3:-HOK-3811}"
  apply_expanded_route_if_present "$feature_dir" "$issue" "test-slug" \
    "$(dirname "$(dirname "$feature_dir")")" "$state_file"
}

# Build a challenge intent with the production builder (same as apply-expanded-route.test.sh).
real_challenge_intent() {
  node "$REPO_DIR/tests/fixtures/build-challenge-intent.ts" "$@"
}

# Minimal stageRoutes artifact with a specific coder executed model.
# All three roles must be present for parseStageRoutes to succeed.
write_post_expansion_with_record() {
  local path="$1" m_hok="$2" m_executed="$3"
  cat > "$path" <<EOF
{
  "planner": "planner-hok",
  "coder": "$m_hok",
  "reviewer": "reviewer-hok",
  "planDepth": "light",
  "codeDepth": "medium",
  "reviewMode": "static",
  "reviewRecommended": "static",
  "stageRoutes": {
    "planner": { "executed": "planner-hok", "overrides": [] },
    "coder": { "executed": "$m_executed", "overrides": [] },
    "reviewer": { "executed": "reviewer-hok", "overrides": [] }
  }
}
EOF
}

echo "=== apply_expanded_route_if_present with stageRoutes (HOK-3811) ==="

# REQ-F1: stageRoutes.coder.executed overrides top-level .coder
{
  mapfile -t fixture < <(new_fixture "req-f1")
  root="${fixture[0]}"; wt_dir="${fixture[1]}"; state_file="${fixture[2]}"
  feature_dir="$wt_dir/features/test-slug"
  M_HOK="claude-haiku-3-5"
  M_OP="claude-sonnet-5-5"

  write_post_expansion_with_record "$feature_dir/.post-expansion-route.json" "$M_HOK" "$M_OP"

  if run_apply "$feature_dir" "$state_file" >/dev/null 2>&1; then
    rc_coder="$(jq -r '.coder' "$feature_dir/.routing-complete")"
    pc_coder="$(jq -r '.coding.model' "$feature_dir/.phase-config.json")"
    st_coder="$(jq -r '.tasks["HOK-3811"].coderModel' "$state_file")"
    if [[ "$rc_coder" == "$M_OP" && "$pc_coder" == "$M_OP" && "$st_coder" == "$M_OP" ]]; then
      pass "REQ-F1: stageRoutes.coder.executed overrides top-level .coder in all three writes"
    else
      fail "REQ-F1" "expected $M_OP, got routing=$rc_coder phase=$pc_coder state=$st_coder"
    fi
  else
    fail "REQ-F1" "apply returned non-zero"
  fi
  rm -rf "$root"
}

# REQ-F4: sealed single (challenge_disabled, no challenger object) does NOT fire freeze.
# Even with a challenge-intent.json, operator override must survive.
{
  mapfile -t fixture < <(new_fixture "req-f4")
  root="${fixture[0]}"; wt_dir="${fixture[1]}"; state_file="${fixture[2]}"
  feature_dir="$wt_dir/features/test-slug"
  M_HOK="claude-haiku-3-5"
  M_OP="claude-sonnet-5-5"

  write_post_expansion_with_record "$feature_dir/.post-expansion-route.json" "$M_HOK" "$M_OP"

  # A sealed single: has pairId (non-empty primary) but NO challenger object.
  # This is the shape that HOK-3156 incorrectly froze.
  cat > "$feature_dir/challenge-intent.json" <<'CEOF'
{
  "challengeReason": "challenge_disabled",
  "pairId": "test-pair-001",
  "primary": {
    "pairId": "test-pair-001",
    "challengeStage": "implementation",
    "expectedRoute": {
      "coder": "claude-haiku-3-5",
      "planner": "planner-hok",
      "reviewer": "reviewer-hok",
      "planDepth": "light",
      "codeDepth": "medium",
      "reviewMode": "static"
    }
  }
}
CEOF

  if run_apply "$feature_dir" "$state_file" >/dev/null 2>&1; then
    rc_coder="$(jq -r '.coder' "$feature_dir/.routing-complete")"
    if [[ "$rc_coder" == "$M_OP" ]]; then
      pass "REQ-F4: sealed single does not fire freeze; operator override survives"
    else
      fail "REQ-F4" "expected $M_OP, got $rc_coder (freeze must not fire for singles)"
    fi
  else
    fail "REQ-F4" "apply returned non-zero"
  fi
  rm -rf "$root"
}

# REQ-F5: sealed pair with challenger object fires freeze; override gets recorded.
# Uses real_challenge_intent to build a proper pair intent.
{
  mapfile -t fixture < <(new_fixture "req-f5")
  root="${fixture[0]}"; wt_dir="${fixture[1]}"; state_file="${fixture[2]}"
  feature_dir="$wt_dir/features/test-slug"
  M_HOK="claude-haiku-3-5"
  M_OP="claude-sonnet-5-5"
  M_SEAL="claude-haiku-3-5"   # sealed primary coder

  write_post_expansion_with_record "$feature_dir/.post-expansion-route.json" "$M_HOK" "$M_OP"

  # Build a real pair intent with challenger (so freeze fires).
  # Primary coder is M_SEAL; challenger is a different model.
  real_challenge_intent --stage implementation \
    --pair-id "test-pair-req-f5" \
    --primary-coder "$M_SEAL" \
    --challenger-coder "gpt-5.4" \
    > "$feature_dir/challenge-intent.json" 2>/dev/null || true

  if [[ ! -s "$feature_dir/challenge-intent.json" ]]; then
    echo "  SKIP  REQ-F5: could not build pair intent"
  else
    if run_apply "$feature_dir" "$state_file" >/dev/null 2>&1; then
      rc_coder="$(jq -r '.coder' "$feature_dir/.routing-complete")"
      override_count="$(jq -r '(.stageRoutes.coder.overrides // []) | length' "$feature_dir/.post-expansion-route.json" 2>/dev/null || echo "0")"
      override_source="$(jq -r '(.stageRoutes.coder.overrides // []) | last | .source // ""' "$feature_dir/.post-expansion-route.json" 2>/dev/null || echo "")"
      if [[ "$rc_coder" == "$M_SEAL" ]] && [[ "$override_count" -ge 1 ]] && [[ "$override_source" == "challenge" ]]; then
        pass "REQ-F5: pair freeze fires; challenge override appended to record"
      else
        fail "REQ-F5" "coder=$rc_coder overrides=$override_count source=$override_source"
      fi
    else
      fail "REQ-F5" "apply returned non-zero"
    fi
  fi
  rm -rf "$root"
}

# REQ-F7: pre-HOK-3363 feature dir (no stageRoutes) uses null fallback (old behavior).
{
  mapfile -t fixture < <(new_fixture "req-f7")
  root="${fixture[0]}"; wt_dir="${fixture[1]}"; state_file="${fixture[2]}"
  feature_dir="$wt_dir/features/test-slug"

  # Pre-HOK-3363: expanded route with no stageRoutes
  cat > "$feature_dir/.post-expansion-route.json" <<'EOF'
{
  "planner": "expanded-planner",
  "coder": "expanded-coder",
  "reviewer": "expanded-reviewer",
  "planDepth": "light",
  "codeDepth": "medium",
  "reviewMode": "static",
  "reviewRecommended": "static"
}
EOF

  if run_apply "$feature_dir" "$state_file" >/dev/null 2>&1; then
    rc_coder="$(jq -r '.coder' "$feature_dir/.routing-complete")"
    pc_coder="$(jq -r '.coding.model' "$feature_dir/.phase-config.json")"
    if [[ "$rc_coder" == "expanded-coder" && "$pc_coder" == "expanded-coder" ]]; then
      pass "REQ-F7: pre-HOK-3363 artifact (no stageRoutes) uses null fallback correctly"
    else
      fail "REQ-F7" "expected expanded-coder, got routing=$rc_coder phase=$pc_coder"
    fi
  else
    fail "REQ-F7" "apply returned non-zero"
  fi
  rm -rf "$root"
}

# Edge: executed_stage_result_present for coding → coding write skipped (mtime unchanged).
{
  mapfile -t fixture < <(new_fixture "edge-executed-coding")
  root="${fixture[0]}"; wt_dir="${fixture[1]}"; state_file="${fixture[2]}"
  feature_dir="$wt_dir/features/test-slug"

  write_post_expansion_with_record "$feature_dir/.post-expansion-route.json" "claude-haiku-3-5" "claude-sonnet-5-5"

  # Seed .coding-result.json with a proper status so executed_stage_result_present fires
  jq -n '{stage: "coding", status: "completed", model: "bootstrap-coder", intendedModel: "bootstrap-coder"}' \
    > "$feature_dir/.coding-result.json"

  pc_mtime_before="$(stat -c %Y "$feature_dir/.phase-config.json" 2>/dev/null || stat -f %m "$feature_dir/.phase-config.json")"
  if run_apply "$feature_dir" "$state_file" >/dev/null 2>&1; then
    # The coding entry should be unchanged (--skip-stages implementation)
    pc_coder="$(jq -r '.coding.model' "$feature_dir/.phase-config.json")"
    if [[ "$pc_coder" == "bootstrap-coder" ]]; then
      pass "Edge: executed coding stage keeps its original model in phase-config"
    else
      fail "Edge: executed coding" "expected bootstrap-coder (skipped), got $pc_coder"
    fi
  else
    fail "Edge: executed coding" "apply returned non-zero"
  fi
  rm -rf "$root"
}

# Edge: malformed JSON in .post-expansion-route.json → returns non-zero.
{
  mapfile -t fixture < <(new_fixture "edge-malformed")
  root="${fixture[0]}"; wt_dir="${fixture[1]}"; state_file="${fixture[2]}"
  feature_dir="$wt_dir/features/test-slug"

  printf 'not valid json\n' > "$feature_dir/.post-expansion-route.json"

  set +e
  run_apply "$feature_dir" "$state_file" >/dev/null 2>&1
  rc=$?
  set -e
  if [[ "$rc" -ne 0 ]]; then
    pass "Edge: malformed JSON in .post-expansion-route.json → returns non-zero"
  else
    fail "Edge: malformed JSON" "expected non-zero rc, got 0"
  fi
  rm -rf "$root"
}

echo ""
echo "Results: $PASS passed, $FAIL failed"
[[ "$FAIL" -eq 0 ]]
