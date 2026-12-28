#!/usr/bin/env bash
# wavemill-test-suite: shell
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
MILL_SCRIPT="$REPO_DIR/shared/lib/wavemill-mill.sh"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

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
      if (depth == 0) {
        exit
      }
    }
  ' "$source_file"
}

# Extract the mill_check_gh_version function from the script
extracted="$(extract_function "$MILL_SCRIPT" "mill_check_gh_version")"
if [[ -z "$extracted" ]]; then
  echo "FAIL: mill_check_gh_version function not found"
  exit 1
fi

# Source the function into a test script
eval "$extracted"

# Mock gh command to return different versions
mock_gh() {
  local version="$1"
  # Create a mock gh script
  cat > "$TMP_DIR/gh" <<EOF
#!/bin/bash
if [[ "\$1" == "--version" ]]; then
  echo "gh version $version"
else
  /usr/bin/gh "\$@"
fi
EOF
  chmod +x "$TMP_DIR/gh"
  export PATH="$TMP_DIR:$PATH"
}

# Test: Accept gh 2.49.0 (exact match)
mock_gh "2.49.0"
if ! mill_check_gh_version; then
  echo "FAIL: should accept gh 2.49.0"
  exit 1
fi
echo "PASS: accepts gh 2.49.0"

# Test: Accept gh 2.49.1 (newer patch)
mock_gh "2.49.1"
if ! mill_check_gh_version; then
  echo "FAIL: should accept gh 2.49.1"
  exit 1
fi
echo "PASS: accepts gh 2.49.1"

# Test: Accept gh 2.50.0 (newer minor)
mock_gh "2.50.0"
if ! mill_check_gh_version; then
  echo "FAIL: should accept gh 2.50.0"
  exit 1
fi
echo "PASS: accepts gh 2.50.0"

# Test: Reject gh 2.48.0 (too old)
mock_gh "2.48.0"
if mill_check_gh_version; then
  echo "FAIL: should reject gh 2.48.0"
  exit 1
fi
echo "PASS: rejects gh 2.48.0"

# Test: Reject gh 2.45.0 (the version from the incident)
mock_gh "2.45.0"
if mill_check_gh_version; then
  echo "FAIL: should reject gh 2.45.0"
  exit 1
fi
echo "PASS: rejects gh 2.45.0"

# Test: Rejection message names the floor and points to docs/cloud-host.md
mock_gh "2.45.0"
reject_output="$(mill_check_gh_version 2>&1 || true)"
if [[ "$reject_output" != *"2.49.0"* ]]; then
  echo "FAIL: rejection message should name the required version 2.49.0"
  exit 1
fi
if [[ "$reject_output" != *"docs/cloud-host.md"* ]]; then
  echo "FAIL: rejection message should point to docs/cloud-host.md"
  exit 1
fi
echo "PASS: rejection message names 2.49.0 and docs/cloud-host.md"

# Test: Reject gh 1.0.0 (way too old)
mock_gh "1.0.0"
if mill_check_gh_version; then
  echo "FAIL: should reject gh 1.0.0"
  exit 1
fi
echo "PASS: rejects gh 1.0.0"

# protects: startup aborting with "command not found" (function defined after
# its call site) instead of the gh version rejection. Drive the real entry
# point with an old gh on PATH and compare the observable output.
mock_gh "2.45.0"
startup_rc=0
mkdir -p "$TMP_DIR/repo" && git -C "$TMP_DIR/repo" init -q
startup_out="$(cd "$TMP_DIR/repo" && bash "$MILL_SCRIPT" 2>&1)" || startup_rc=$?
if [[ "$startup_rc" == "0" ]]; then
  echo "FAIL: mill startup should exit non-zero with gh 2.45.0"
  exit 1
fi
if [[ "$startup_out" == *"mill_check_gh_version: command not found"* ]]; then
  echo "FAIL: startup hit 'command not found' for mill_check_gh_version"
  exit 1
fi
if [[ "$startup_out" != *"gh version 2.49.0 or later required"* ]]; then
  echo "FAIL: startup should report the gh version floor; got: $startup_out"
  exit 1
fi
echo "PASS: mill startup rejects old gh with the version message"

echo "All tests passed"
