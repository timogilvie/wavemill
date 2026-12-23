#!/usr/bin/env bash
# HOK-3405: _update_effective_max_parallel lives once in wavemill-common.sh.
# Tests: below-threshold load → full limit; above-threshold → 1; unreadable
# load → full limit; model health still lowers limit on its own; both triggers
# at once → host-load cause preferred.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
COMMON="$REPO_DIR/shared/lib/wavemill-common.sh"

TMP="$(mktemp -d -t wavemill-eff-max-XXXXXX)"
trap 'rm -rf "$TMP"' EXIT

PASS=0
FAIL=0
pass() { printf '  PASS  %s\n' "$1"; PASS=$((PASS + 1)); }
fail() { printf '  FAIL  %s\n' "$1"; FAIL=$((FAIL + 1)); }

check_eq() {
  local label="$1" actual="$2" expected="$3"
  if [[ "$actual" == "$expected" ]]; then
    pass "$label"
  else
    printf '    expected: %q\n    actual:   %q\n' "$expected" "$actual"
    fail "$label"
  fi
}

echo "=== _update_effective_max_parallel (HOK-3405) ==="

# Helper: run the function under a controlled environment.
# Args: load_file(path|"missing") cores model_healthy(0=yes,1=no) mode max_parallel
run_case() {
  local load_file="$1" cores="$2" healthy="$3" mode="$4" max="$5"
  local env_load=""
  if [[ "$load_file" != "missing" ]]; then
    env_load="export WAVEMILL_HOST_LOAD_5M_FILE=$(printf '%q' "$load_file");"
  fi
  bash -c "
set -euo pipefail
export WAVEMILL_HOST_CORES_OVERRIDE=$(printf '%q' "$cores")
${env_load}
export REPO_DIR=/nonexistent
export MAX_PARALLEL=$max

# Stub wavemill_run_tool before sourcing so the common.sh body doesn't fail.
wavemill_run_tool() { :; }

source $(printf '%q' "$COMMON")

# Override after sourcing so common.sh definitions don't shadow the stubs.
has_any_healthy_model() { return $healthy; }
_global_operating_mode() { echo $(printf '%q' "$mode"); }

_update_effective_max_parallel
printf '%s|%s\n' \"\$EFFECTIVE_MAX_PARALLEL\" \"\${EFFECTIVE_MAX_PARALLEL_CAUSE:-}\"
"
}

# --- Case 1: load below threshold, healthy models → full limit, no cause ---
load_file="$TMP/load.txt"
printf '4.0\n' > "$load_file"   # 4 < 2*8=16
result=$(run_case "$load_file" 8 0 normal 4)
check_eq "below threshold + healthy → full limit" "${result%|*}" "4"
check_eq "below threshold + healthy → no cause"   "${result#*|}" ""

# --- Case 2: load above threshold, healthy models → 1, cause=host-load ---
printf '20.0\n' > "$load_file"  # 20 > 2*8=16
result=$(run_case "$load_file" 8 0 normal 4)
check_eq "above threshold + healthy → limit 1"         "${result%|*}" "1"
check_eq "above threshold + healthy → cause host-load" "${result#*|}" "host-load"

# --- Case 3: unreadable load file (nonexistent path) → full limit, no cause ---
# Pass a nonexistent path so WAVEMILL_HOST_LOAD_5M_FILE is set but not readable,
# exercising the early-return branch instead of falling through to /proc/loadavg.
result=$(run_case "$TMP/does-not-exist.txt" 8 0 normal 4)
check_eq "missing load file + healthy → full limit" "${result%|*}" "4"
check_eq "missing load file + healthy → no cause"   "${result#*|}" ""

# --- Case 4: below threshold, all models degraded (survival) → 1, models-degraded ---
printf '4.0\n' > "$load_file"
result=$(run_case "$load_file" 8 1 survival 4)
check_eq "below threshold + survival → limit 1"             "${result%|*}" "1"
check_eq "below threshold + survival → cause models-degraded" "${result#*|}" "models-degraded"

# --- Case 5: below threshold, all models degraded (constrained), MAX>3 → 3, models-degraded ---
result=$(run_case "$load_file" 8 1 constrained 7)
check_eq "below threshold + constrained + MAX=7 → limit 3"              "${result%|*}" "3"
check_eq "below threshold + constrained + MAX=7 → cause models-degraded" "${result#*|}" "models-degraded"

# --- Case 6: both triggers, same resulting limit → host-load cause preferred ---
printf '20.0\n' > "$load_file"  # load → limit 1; survival also → 1
result=$(run_case "$load_file" 8 1 survival 4)
check_eq "both triggers + same limit → limit 1"            "${result%|*}" "1"
check_eq "both triggers + same limit → cause host-load"    "${result#*|}" "host-load"

# --- Case 7: unreadable cores → full limit (no load effect) ---
printf '20.0\n' > "$load_file"
# Override cores to empty by unsetting the override and providing a fake getconf
result=$(bash -c "
set -euo pipefail
export WAVEMILL_HOST_LOAD_5M_FILE=$(printf '%q' "$load_file")
export REPO_DIR=/nonexistent
export MAX_PARALLEL=4
# No WAVEMILL_HOST_CORES_OVERRIDE; stub getconf/sysctl/nproc to fail
wavemill_run_tool() { :; }
getconf() { return 1; }
sysctl() { return 1; }
nproc() { return 1; }
source $(printf '%q' "$COMMON")
has_any_healthy_model() { return 0; }
_global_operating_mode() { echo normal; }
_update_effective_max_parallel
printf '%s|%s\n' \"\$EFFECTIVE_MAX_PARALLEL\" \"\${EFFECTIVE_MAX_PARALLEL_CAUSE:-}\"
")
check_eq "unreadable cores → full limit" "${result%|*}" "4"
check_eq "unreadable cores → no cause"   "${result#*|}" ""

echo ""
echo "--- Results: $PASS passed, $FAIL failed ---"
exit $(( FAIL > 0 ? 1 : 0 ))
