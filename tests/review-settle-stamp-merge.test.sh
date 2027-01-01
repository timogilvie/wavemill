#!/usr/bin/env bash
# REQ-F6 (HOK-3690): _stage_stamp_settled_without_result preserves review
# artifacts when stamping a failed result. The five fields —
# prTitle, prBody, reviewIterations with blocker accounts, and dismissedBlockers —
# must survive the stamp even when the incoming artifacts_json does not carry
# them (the stamp only writes terminationClass / exitEvidence / etc.).
#
# This test exercises the production function _stage_stamp_merge_review_artifacts
# extracted from wavemill-monitor.sh (via extract_function), not a verbatim copy.
#
# Cases:
#   M1  Running review result with all five fields; stamp merges all five.
#   M2  Running result with only prTitle and reviewIterations; only those two survive.
#   M3  Running result with no artifacts; stamp is not affected (no merge).
#   M4  Running result with null field values; nulls are dropped (not merged).
#   M5  Stamp artifacts already carry prTitle; preserved value wins (agent-recorded wins).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
MONITOR_SCRIPT="$REPO_DIR/shared/lib/wavemill-monitor.sh"

PASS=0
FAIL=0

pass() { echo "  PASS  $1"; PASS=$((PASS + 1)); }
fail() { echo "  FAIL  $1"; FAIL=$((FAIL + 1)); }

if ! command -v jq >/dev/null 2>&1; then
  echo "jq not available; skipping review-settle-stamp-merge tests" >&2
  exit 0
fi

TEST_TMP="$(mktemp -d)"
trap 'rm -rf "$TEST_TMP"' EXIT

# Extract and load the production _stage_stamp_merge_review_artifacts function.
extract_function() {
  local source_file="$1"
  local function_name="$2"
  awk -v name="$function_name" '
    function brace_delta(line, stripped, opens, closes) {
      stripped = line
      gsub(/"([^"\\]|\\.)*"/, "\"\"", stripped)
      gsub(/\047([^\047\\]|\\.)*\047/, "\047\047", stripped)
      opens = gsub(/\{/, "{", stripped)
      closes = gsub(/\}/, "}", stripped)
      return opens - closes
    }
    $0 ~ "^" name "\\(\\)[[:space:]]*\\{" {
      capture = 1
      depth = 0
    }
    capture {
      print
      depth += brace_delta($0)
      if (depth == 0) exit
    }
  ' "$source_file"
}

merge_fn_file="$TEST_TMP/merge-fn.sh"
extract_function "$MONITOR_SCRIPT" "_stage_stamp_merge_review_artifacts" > "$merge_fn_file"
if [[ ! -s "$merge_fn_file" ]]; then
  echo "ERROR: could not extract _stage_stamp_merge_review_artifacts from $MONITOR_SCRIPT" >&2
  exit 1
fi
# shellcheck disable=SC1090
source "$merge_fn_file"

# Thin wrapper so test cases use a consistent name.
apply_stamp_merge() {
  _stage_stamp_merge_review_artifacts "$1" "$2"
}

echo "=== M1 — Tool iterations and PR metadata survive the stamp ==="
state_dir="$TEST_TMP/m1"
mkdir -p "$state_dir"
cat > "$state_dir/.review-result.json" <<'EOF'
{
  "status": "running",
  "artifacts": {
    "prTitle": "feat: implement new feature",
    "prBody": "## Summary\n\nThis PR implements the feature.",
    "reviewIterations": [{"iteration": 1, "verdict": "ready", "headSha": "abc123", "blockerAccounts": [{"id": "rb-2", "status": "fixed", "evidence": "Test passes on the reviewed head."}]}],
    "dismissedBlockers": [{"id": "rb-1", "reason": "addressed"}],
    "blockerResolutions": [{"id": "rb-2", "status": "fixed"}]
  }
}
EOF
stamp_artifacts='{"type":"review","terminationClass":"interrupted","exitEvidence":{},"validationState":"unknown"}'
result="$(apply_stamp_merge "$state_dir" "$stamp_artifacts")"
all_pass=true
for field in prTitle prBody reviewIterations dismissedBlockers; do
  val="$(jq -r ".$field // \"missing\"" <<<"$result" 2>/dev/null)"
  if [[ "$val" == "missing" || "$val" == "null" ]]; then
    fail "M1: field $field missing from merged stamp artifacts"
    all_pass=false
  fi
done
$all_pass && pass "All four fields survive a stamp on a running review result"
if jq -e '.reviewIterations[0].blockerAccounts[0].id == "rb-2" and (has("blockerResolutions") | not)' <<<"$result" >/dev/null; then
  pass "Stamp preserves the tool blocker account and drops retired metadata"
else
  fail "M1: stamp did not preserve only the authoritative blocker account"
fi

echo ""
echo "=== M2 — Only prTitle and reviewIterations present: only those two survive ==="
state_dir="$TEST_TMP/m2"
mkdir -p "$state_dir"
cat > "$state_dir/.review-result.json" <<'EOF'
{
  "status": "running",
  "artifacts": {
    "prTitle": "feat: partial",
    "reviewIterations": [{"iteration": 1, "verdict": "not_ready"}]
  }
}
EOF
result="$(apply_stamp_merge "$state_dir" "$stamp_artifacts")"
title_val="$(jq -r '.prTitle // "missing"' <<<"$result" 2>/dev/null)"
iters_val="$(jq -r '.reviewIterations // "missing"' <<<"$result" 2>/dev/null)"
body_val="$(jq -r '.prBody // "missing"' <<<"$result" 2>/dev/null)"
if [[ "$title_val" == "feat: partial" && "$iters_val" != "missing" && "$body_val" == "missing" ]]; then
  pass "Only prTitle and reviewIterations survive; prBody (absent) is not injected"
else
  fail "M2: unexpected merged result — title=$title_val body=$body_val"
fi

echo ""
echo "=== M3 — No artifacts in running result: stamp is unaffected ==="
state_dir="$TEST_TMP/m3"
mkdir -p "$state_dir"
cat > "$state_dir/.review-result.json" <<'EOF'
{"status": "running"}
EOF
result="$(apply_stamp_merge "$state_dir" "$stamp_artifacts")"
title_val="$(jq -r '.prTitle // "missing"' <<<"$result" 2>/dev/null)"
term_val="$(jq -r '.terminationClass // "missing"' <<<"$result" 2>/dev/null)"
if [[ "$title_val" == "missing" && "$term_val" == "interrupted" ]]; then
  pass "No artifacts: stamp passes through without changes"
else
  fail "M3: unexpected result — title=$title_val terminationClass=$term_val"
fi

echo ""
echo "=== M4 — Null field values are dropped (not merged) ==="
state_dir="$TEST_TMP/m4"
mkdir -p "$state_dir"
cat > "$state_dir/.review-result.json" <<'EOF'
{
  "status": "running",
  "artifacts": {
    "prTitle": "real title",
    "prBody": null,
    "dismissedBlockers": null,
    "blockerResolutions": null
  }
}
EOF
result="$(apply_stamp_merge "$state_dir" "$stamp_artifacts")"
title_val="$(jq -r '.prTitle // "missing"' <<<"$result" 2>/dev/null)"
body_val="$(jq -r '.prBody // "absent"' <<<"$result" 2>/dev/null)"
if [[ "$title_val" == "real title" && "$body_val" == "absent" ]]; then
  pass "Null artifact fields are excluded; non-null fields survive"
else
  fail "M4: unexpected result — title=$title_val body=$body_val"
fi

echo ""
echo "=== M5 — Stamp artifacts already carry prTitle: merge does not overwrite ==="
state_dir="$TEST_TMP/m5"
mkdir -p "$state_dir"
cat > "$state_dir/.review-result.json" <<'EOF'
{
  "status": "running",
  "artifacts": {
    "prTitle": "title from review result",
    "prBody": "body from review result"
  }
}
EOF
# Stamp already has a prTitle (edge case: a later legitimate completed write).
stamp_with_title='{"type":"review","terminationClass":"interrupted","prTitle":"title from stamp"}'
result="$(apply_stamp_merge "$state_dir" "$stamp_with_title")"
title_val="$(jq -r '.prTitle // "missing"' <<<"$result" 2>/dev/null)"
# `. + $preserved` means the preserved (agent-recorded) value overwrites the stamp
# when both are present. That is intentional: the stamp only writes termination
# fields (terminationClass, exitEvidence, etc.) and should not replace what the
# reviewer recorded. Here we verify prBody is preserved and the preserved prTitle
# overwrites the stamp's prTitle.
body_val="$(jq -r '.prBody // "missing"' <<<"$result" 2>/dev/null)"
if [[ "$body_val" == "body from review result" && "$title_val" == "title from review result" ]]; then
  pass "Preserved value wins over stamp value; prBody and prTitle from running result survive"
else
  fail "M5: unexpected merged result — title=$title_val body=$body_val"
fi

echo ""
echo "--- Results: $PASS passed, $FAIL failed ---"

if (( FAIL > 0 )); then
  exit 1
fi
