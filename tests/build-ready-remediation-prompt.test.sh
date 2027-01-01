#!/usr/bin/env bash
# Behavioural test for build_ready_remediation_prompt (HOK-3787/REQ-F9).
#
# Protects against: the forbidden "Fix only the ready-check failure." phrase
# being re-introduced into the remediation prompt, causing agents to fix only
# the shown CI failure and push a head that still fails other suites.
#
# This is a behavioural test per HOK-3237: build_ready_remediation_prompt is
# extracted and called at runtime; the oracle is the rendered heredoc output,
# not the source text of agent-adapters.sh.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ADAPTER_FILE="$REPO_DIR/shared/lib/agent-adapters.sh"

PASS=0
FAIL=0

pass() { echo "  PASS  $1"; PASS=$((PASS + 1)); }
fail() { echo "  FAIL  $1"; FAIL=$((FAIL + 1)); }

check_contains() {
  local name="$1" haystack="$2" needle="$3"
  if [[ "$haystack" == *"$needle"* ]]; then
    pass "$name"
  else
    printf "    missing: %s\n" "$needle"
    fail "$name"
  fi
}

check_not_contains() {
  local name="$1" haystack="$2" needle="$3"
  if [[ "$haystack" == *"$needle"* ]]; then
    printf "    unexpected: %s\n" "$needle"
    fail "$name"
  else
    pass "$name"
  fi
}

# Extract build_ready_remediation_prompt without loading the full agent-adapters
# dependency chain.  extract_function captures the function body by brace
# counting; the oracle is the rendered heredoc output at runtime — this is a
# behavioural test per HOK-3237.
extract_function() {
  local source_file="$1" function_name="$2"
  awk -v name="$function_name" '
    function brace_delta(line, opened, closed) {
      opened = gsub(/\{/, "{", line)
      closed = gsub(/\}/, "}", line)
      return opened - closed
    }
    $0 ~ "^" name "\\(\\) \\{" { capture=1; depth=0 }
    capture {
      print
      depth += brace_delta($0)
      if (depth == 0) { exit }
    }
  ' "$source_file"
}

FUNC_FILE="$(mktemp)"
trap 'rm -f "$FUNC_FILE"' EXIT

extract_function "$ADAPTER_FILE" "build_ready_remediation_prompt" > "$FUNC_FILE"

if [[ ! -s "$FUNC_FILE" ]]; then
  echo "ERROR: failed to extract build_ready_remediation_prompt from agent-adapters.sh"
  exit 1
fi

# shellcheck source=/dev/null
source "$FUNC_FILE"

# Call with representative args matching the function signature:
#   pr_number branch wt_dir status_file base_branch attempt_number max_attempts
#   failed_checks_summary ready_result_path
rendered="$(build_ready_remediation_prompt \
  "123" \
  "task/hok-3787-test" \
  "/tmp/fake-wt" \
  "/tmp/fake-status.txt" \
  "main" \
  "2" \
  "3" \
  "unit-shard-2" \
  "/tmp/fake-ready-result.json")"

echo "--- build_ready_remediation_prompt rendered output ---"

check_contains "contains full-suite instruction (HOK-3787)" \
  "$rendered" \
  "Fix every test-suite failure, not just the one CI showed first; the publish seam verifies the full suite before pushing."

check_not_contains "does not contain the retired single-failure instruction" \
  "$rendered" \
  "Fix only the ready-check failure."

check_contains "contains the failing check summary in the prompt" \
  "$rendered" \
  "unit-shard-2"

check_contains "contains the PR number" \
  "$rendered" \
  "PR #123"

check_contains "contains the attempt counter" \
  "$rendered" \
  "2/3"

echo ""
echo "Results: $PASS passed, $FAIL failed"
[[ $FAIL -eq 0 ]]
