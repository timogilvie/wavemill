#!/usr/bin/env bash
# Tests for score_and_rank_issues (HOK-3776): rank by priority then estimate then age.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
export REPO_DIR

PASS=0
FAIL=0

pass() { echo "  PASS  $1"; PASS=$((PASS + 1)); }
fail() { echo "  FAIL  $1"; FAIL=$((FAIL + 1)); }

check_eq() {
  local name="$1" expected="$2" actual="$3"
  if [[ "$expected" == "$actual" ]]; then
    pass "$name"
  else
    echo "    expected: $expected"
    echo "    actual:   $actual"
    fail "$name"
  fi
}

# Helper: run score_and_rank_issues with inline JSON and return pipe-delimited lines
_rank() {
  local backlog_json="$1"
  local limit="${2:-9}"
  REPO_DIR="$REPO_DIR" bash -lc "
    set -euo pipefail
    source \"\$REPO_DIR/shared/lib/wavemill-common.sh\"
    score_and_rank_issues $(printf '%q' "$backlog_json") $limit '[]'
  "
}

# --- Priority ordering ---

test_priority_order_urgent_beats_high_beats_medium_beats_low() {
  local output ids
  output=$(_rank '[
    {"id":"HOK-4","title":"Low","description":"","state":"Backlog","labels":[],"priority":4,"estimate":1,"blocks":[],"dependsOn":[]},
    {"id":"HOK-3","title":"Medium","description":"","state":"Backlog","labels":[],"priority":3,"estimate":1,"blocks":[],"dependsOn":[]},
    {"id":"HOK-2","title":"High","description":"","state":"Backlog","labels":[],"priority":2,"estimate":1,"blocks":[],"dependsOn":[]},
    {"id":"HOK-1","title":"Urgent","description":"","state":"Backlog","labels":[],"priority":1,"estimate":1,"blocks":[],"dependsOn":[]}
  ]')

  ids="$(awk -F'|' '{print $1}' <<<"$output" | tr '\n' ',')"
  check_eq "priority order: urgent,high,medium,low" "HOK-1,HOK-2,HOK-3,HOK-4," "$ids"
}

# --- Priority 0 (unscored) treated as Medium (3) ---

test_no_priority_treated_as_medium() {
  local output first second third
  output=$(_rank '[
    {"id":"HOK-10","title":"High","description":"","state":"Backlog","labels":[],"priority":2,"estimate":1,"blocks":[],"dependsOn":[]},
    {"id":"HOK-11","title":"Unscored","description":"","state":"Backlog","labels":[],"priority":0,"estimate":1,"blocks":[],"dependsOn":[]},
    {"id":"HOK-12","title":"Low","description":"","state":"Backlog","labels":[],"priority":4,"estimate":1,"blocks":[],"dependsOn":[]}
  ]')

  first="$(sed -n '1p' <<<"$output" | cut -d'|' -f1)"
  second="$(sed -n '2p' <<<"$output" | cut -d'|' -f1)"
  third="$(sed -n '3p' <<<"$output" | cut -d'|' -f1)"
  check_eq "high ranks above unscored (medium)" "HOK-10" "$first"
  check_eq "unscored ranks as medium" "HOK-11" "$second"
  check_eq "low ranks below medium" "HOK-12" "$third"
}

# --- Estimate tiebreaker within same priority ---

test_smaller_estimate_wins_within_same_priority() {
  local output first second
  output=$(_rank '[
    {"id":"HOK-20","title":"High large","description":"","state":"Backlog","labels":[],"priority":2,"estimate":4,"blocks":[],"dependsOn":[]},
    {"id":"HOK-21","title":"High small","description":"","state":"Backlog","labels":[],"priority":2,"estimate":1,"blocks":[],"dependsOn":[]}
  ]')

  first="$(sed -n '1p' <<<"$output" | cut -d'|' -f1)"
  second="$(sed -n '2p' <<<"$output" | cut -d'|' -f1)"
  check_eq "smaller estimate wins within same priority" "HOK-21" "$first"
  check_eq "larger estimate ranks second" "HOK-20" "$second"
}

# --- Missing estimate defaults to 2 ---

test_missing_estimate_treated_as_2() {
  local output first second third
  output=$(_rank '[
    {"id":"HOK-30","title":"Est 1","description":"","state":"Backlog","labels":[],"priority":2,"estimate":1,"blocks":[],"dependsOn":[]},
    {"id":"HOK-31","title":"No est","description":"","state":"Backlog","labels":[],"priority":2,"estimate":null,"blocks":[],"dependsOn":[]},
    {"id":"HOK-32","title":"Est 4","description":"","state":"Backlog","labels":[],"priority":2,"estimate":4,"blocks":[],"dependsOn":[]}
  ]')

  first="$(sed -n '1p' <<<"$output" | cut -d'|' -f1)"
  second="$(sed -n '2p' <<<"$output" | cut -d'|' -f1)"
  third="$(sed -n '3p' <<<"$output" | cut -d'|' -f1)"
  check_eq "est=1 ranks first" "HOK-30" "$first"
  check_eq "null estimate (=2) ranks second" "HOK-31" "$second"
  check_eq "est=4 ranks last" "HOK-32" "$third"
}

# --- Age tiebreaker: older (lower id) wins ---

test_older_issue_wins_same_priority_and_estimate() {
  local output first second
  output=$(_rank '[
    {"id":"HOK-102","title":"Newer","description":"","state":"Backlog","labels":[],"priority":2,"estimate":2,"blocks":[],"dependsOn":[]},
    {"id":"HOK-101","title":"Older","description":"","state":"Backlog","labels":[],"priority":2,"estimate":2,"blocks":[],"dependsOn":[]}
  ]')

  first="$(sed -n '1p' <<<"$output" | cut -d'|' -f1)"
  second="$(sed -n '2p' <<<"$output" | cut -d'|' -f1)"
  check_eq "older issue wins as tiebreaker" "HOK-101" "$first"
  check_eq "newer issue is second" "HOK-102" "$second"
}

# --- Description length does not affect order ---

test_description_length_does_not_affect_order() {
  local output first second
  output=$(REPO_DIR="$REPO_DIR" bash -lc '
    set -euo pipefail
    source "$REPO_DIR/shared/lib/wavemill-common.sh"
    backlog_json=$(cat <<'"'"'EOF'"'"'
[
  {
    "id": "HOK-50",
    "title": "Short desc",
    "description": "",
    "state": "Backlog",
    "labels": [],
    "priority": 2,
    "estimate": 2,
    "blocks": [],
    "dependsOn": []
  },
  {
    "id": "HOK-51",
    "title": "Long desc",
    "description": "## 1. Objective\nDetailed task packet with lots of info.\n## Technical Context\nMore details.\n## Success Criteria\nEven more here.",
    "state": "Backlog",
    "labels": [],
    "priority": 2,
    "estimate": 2,
    "blocks": [],
    "dependsOn": []
  }
]
EOF
)
    score_and_rank_issues "$backlog_json" 2 "[]"
  ')

  first="$(sed -n '1p' <<<"$output" | cut -d'|' -f1)"
  second="$(sed -n '2p' <<<"$output" | cut -d'|' -f1)"
  check_eq "older issue wins regardless of description length" "HOK-50" "$first"
  check_eq "detailed description does not boost ranking" "HOK-51" "$second"
}

# --- blocked_by_count field is set correctly ---

test_blocked_task_has_nonzero_blocked_by_count() {
  local output blocked_by_count
  output=$(_rank '[
    {"id":"HOK-60","title":"Blocked","description":"","state":"Backlog","labels":[],"priority":2,"estimate":1,"blocks":[],"dependsOn":["HOK-99","HOK-98"]}
  ]')

  blocked_by_count="$(sed -n '1p' <<<"$output" | cut -d'|' -f7)"
  check_eq "blocked_by_count is 2 when dependsOn has 2 entries" "2" "$blocked_by_count"
}

# --- has_detailed_plan field is still set ---

test_has_detailed_plan_field_still_set() {
  local output has_plan no_plan
  output=$(_rank '[
    {"id":"HOK-70","title":"With plan","description":"## 1. Objective\nSomething","state":"Backlog","labels":[],"priority":2,"estimate":1,"blocks":[],"dependsOn":[]},
    {"id":"HOK-71","title":"No plan","description":"","state":"Backlog","labels":[],"priority":2,"estimate":4,"blocks":[],"dependsOn":[]}
  ]')

  has_plan="$(grep '^HOK-70|' <<<"$output" | cut -d'|' -f6)"
  no_plan="$(grep '^HOK-71|' <<<"$output" | cut -d'|' -f6)"
  check_eq "has_detailed_plan is true when description matches" "true" "$has_plan"
  check_eq "has_detailed_plan is false when description is empty" "false" "$no_plan"
}

# --- Run all tests ---
test_priority_order_urgent_beats_high_beats_medium_beats_low
test_no_priority_treated_as_medium
test_smaller_estimate_wins_within_same_priority
test_missing_estimate_treated_as_2
test_older_issue_wins_same_priority_and_estimate
test_description_length_does_not_affect_order
test_blocked_task_has_nonzero_blocked_by_count
test_has_detailed_plan_field_still_set

echo
echo "Passed: $PASS"
echo "Failed: $FAIL"

if (( FAIL > 0 )); then
  exit 1
fi
