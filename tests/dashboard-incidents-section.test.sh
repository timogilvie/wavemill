#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STATUS_LIB="$REPO_DIR/shared/lib/wavemill-status.sh"

extract_function() {
  local file="$1"
  local name="$2"
  awk -v name="$name" '
    $0 ~ ("^" name "\\(\\)") { capture=1; found=1 }
    capture { print }
    capture && /^}/ { exit }
    END { if (!found) exit 1 }
  ' "$file"
}

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

FUNCS_FILE="$TMP_DIR/incidents-functions.sh"
# HOK-3716: render_incidents_section now reads ATTENTION_FREE_ITEMS, not index.json.
# Helper functions remain for other callers.
extract_function "$STATUS_LIB" wavemill_incident_index_path > "$FUNCS_FILE"
extract_function "$STATUS_LIB" format_incident_since >> "$FUNCS_FILE"
extract_function "$STATUS_LIB" incident_severity_color >> "$FUNCS_FILE"
extract_function "$STATUS_LIB" render_incidents_section >> "$FUNCS_FILE"

# shellcheck source=/dev/null
source "$FUNCS_FILE"

FRAME="$TMP_DIR/frame.txt"
WAVEMILL_MILLED_REPO_DIR="$TMP_DIR/repo"
mkdir -p "$WAVEMILL_MILLED_REPO_DIR"
EL=""
B=""
N=""
D=""
G=""
Y=""
R=""

# HOK-3716: ATTENTION_FREE_ITEMS items use unit-separator (\037) format: kind\037summary\037affected
declare -ga ATTENTION_FREE_ITEMS=()
sep=$'\037'

assert_contains() {
  local haystack="$1"
  local needle="$2"
  local label="$3"
  if [[ "$haystack" != *"$needle"* ]]; then
    echo "missing $label: $needle" >&2
    printf '%s\n' "$haystack" >&2
    exit 1
  fi
}

assert_not_contains() {
  local haystack="$1"
  local needle="$2"
  local label="$3"
  if [[ "$haystack" == *"$needle"* ]]; then
    echo "unexpected $label: $needle" >&2
    printf '%s\n' "$haystack" >&2
    exit 1
  fi
}

# --- Single incident item ---
: > "$FRAME"
ATTENTION_FREE_ITEMS=("incident${sep}eval job eval-HOK-2893-primary-1265 ended failed${sep}HOK-2893")
render_incidents_section
single_out="$(cat "$FRAME")"
assert_contains "$single_out" "🔥 INCIDENTS (1)" "single header"
assert_contains "$single_out" "eval job eval-HOK-2893-primary-1265 ended failed" "single summary"
assert_contains "$single_out" "tasks: HOK-2893" "single affected"
if [[ "$(grep -c '^🔥  ' "$FRAME")" != "1" ]]; then
  echo "expected exactly one incident row" >&2
  printf '%s\n' "$single_out" >&2
  exit 1
fi

# --- Multiple incident items ---
: > "$FRAME"
ATTENTION_FREE_ITEMS=(
  "incident${sep}eval job A failed${sep}HOK-1"
  "incident${sep}eval job B failed${sep}HOK-2"
  "fleet-incident${sep}fleet endpoint failure${sep}HOK-3, HOK-4"
)
render_incidents_section
multi_out="$(cat "$FRAME")"
assert_contains "$multi_out" "🔥 INCIDENTS (3)" "multi header"
assert_contains "$multi_out" "eval job A failed" "multi item A"
assert_contains "$multi_out" "eval job B failed" "multi item B"
assert_contains "$multi_out" "fleet endpoint failure" "fleet item"
if [[ "$(grep -c '^🔥  ' "$FRAME")" != "3" ]]; then
  echo "expected three incident rows" >&2
  printf '%s\n' "$multi_out" >&2
  exit 1
fi

# --- Non-incident items are filtered out ---
: > "$FRAME"
ATTENTION_FREE_ITEMS=(
  "queue-alert${sep}queue degraded${sep}"
  "incident${sep}this one shows${sep}HOK-5"
  "malformed-challenge${sep}challenge missing slug${sep}HOK-6"
)
render_incidents_section
filtered_out="$(cat "$FRAME")"
assert_contains "$filtered_out" "this one shows" "incident item present"
assert_not_contains "$filtered_out" "queue degraded" "queue item hidden"
assert_not_contains "$filtered_out" "challenge missing slug" "non-incident item hidden"

# --- Empty ATTENTION_FREE_ITEMS renders nothing ---
: > "$FRAME"
ATTENTION_FREE_ITEMS=()
render_incidents_section
empty_out="$(cat "$FRAME")"
if [[ -n "$empty_out" ]]; then
  echo "empty ATTENTION_FREE_ITEMS should render nothing" >&2
  printf '%s\n' "$empty_out" >&2
  exit 1
fi

# --- No incident items in ATTENTION_FREE_ITEMS renders nothing ---
: > "$FRAME"
ATTENTION_FREE_ITEMS=("queue-alert${sep}queue degraded${sep}")
render_incidents_section
no_incident_out="$(cat "$FRAME")"
if [[ -n "$no_incident_out" ]]; then
  echo "no incident items should render nothing" >&2
  printf '%s\n' "$no_incident_out" >&2
  exit 1
fi

# --- Item without affected tasks shows no tasks line ---
: > "$FRAME"
ATTENTION_FREE_ITEMS=("incident${sep}session job state-invariants timed out${sep}")
render_incidents_section
no_task_out="$(cat "$FRAME")"
assert_contains "$no_task_out" "session job state-invariants timed out" "session job summary"
assert_not_contains "$no_task_out" "tasks:" "no tasks line for empty affected"

# HOK-3094: wavemill_incident_index_path still works (used by other callers or tests).
WAVEMILL_INSTALL_DIR="$TMP_DIR/install"
MILL_STATE_DIR="$TMP_DIR/milled-repo/.wavemill"
mkdir -p "$WAVEMILL_INSTALL_DIR/.wavemill/incidents" "$MILL_STATE_DIR/incidents"
STATE_FILE="$MILL_STATE_DIR/workflow-state.json"
index_path="$(wavemill_incident_index_path)"
assert_contains "$index_path" "$MILL_STATE_DIR/incidents/index.json" "wavemill_incident_index_path resolves from STATE_FILE"

echo "dashboard-incidents-section tests passed"
