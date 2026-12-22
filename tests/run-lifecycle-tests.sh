#!/usr/bin/env bash
set -u -o pipefail

# Focused lifecycle integration gate.
#
# Runs every test that declares `# wavemill-test-suite: lifecycle` via
# shared/lib/test-discovery.ts (HOK-3689). Tests without that marker run
# in the shell suite instead and are not duplicated here.
#
# Keep this runner thin: scenario logic belongs in the individual test files
# so failures include their existing expected/actual details and logs.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

PASS=0
FAIL=0

pass() { echo "  PASS  $1"; PASS=$((PASS + 1)); }
fail() { echo "  FAIL  $1"; FAIL=$((FAIL + 1)); }

run_lifecycle_test() {
  local name="$1"
  shift

  echo ""
  echo "=== $name ==="
  echo "Running: $*"

  if (cd "$REPO_DIR" && "$@"); then
    pass "$name"
  else
    local status=$?
    fail "$name exited with status $status"
  fi
}

echo "=== Wavemill Lifecycle Integration Tests ==="

# Discover lifecycle-marked tests via test-discovery.ts (single source of truth).
if ! DISCOVERED="$(cd "$REPO_DIR" && node tools/discover-tests.ts --suite lifecycle)"; then
  echo "run-lifecycle-tests.sh: test discovery failed" >&2
  exit 2
fi
LIFECYCLE_TESTS=()
while IFS= read -r line; do
  [[ -n "$line" ]] && LIFECYCLE_TESTS+=("$line")
done <<< "$DISCOVERED"

if (( ${#LIFECYCLE_TESTS[@]} == 0 )); then
  echo "run-lifecycle-tests.sh: no lifecycle-marked tests discovered" >&2
  exit 2
fi

for test_file in "${LIFECYCLE_TESTS[@]}"; do
  name="$(basename "$test_file")"
  if [[ "$test_file" == *.ts ]]; then
    run_lifecycle_test "$name" node --test "$test_file"
  else
    run_lifecycle_test "$name" bash "$test_file"
  fi
done

echo ""
echo "--- Lifecycle Results: $PASS passed, $FAIL failed ---"

if [[ "$FAIL" -gt 0 ]]; then
  exit 1
fi

exit 0
