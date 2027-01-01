#!/usr/bin/env bash
# wavemill-test-suite: standalone (run by its own npm script in package.json)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

cd "$REPO_DIR"

run_check() {
  local name="$1"
  shift
  echo
  echo "=== $name ==="
  "$@"
}

echo "Native agent launch certification suite"
echo "Repository: $REPO_DIR"

# These tests directly depend on WAVEMILL_NATIVE_CERTIFICATION_ROOT: they read
# or write the certification store and their behaviour changes under a custom
# store. All other tests from the former typed list run in the standard
# shell/unit/custom suites and are not duplicated here (HOK-3689).

run_check "Shell launchers, unsupported-stage fail-closed guards, and challenger routing" \
  bash tests/launch-native-planning-phase.test.sh

echo
echo "PASS: native agent launch certification suite completed"
