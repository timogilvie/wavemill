#!/usr/bin/env bash
# Behavioural tests for wavemill-run-tool.sh (HOK-3692).
#
# Verifies that wavemill_run_tool resolves bare tool names to absolute paths
# when each of the three consumer files is sourced before (or without)
# wavemill-common.sh. This catches the class of regression where a weak
# fallback wins and passes bare names directly to node.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LIB_DIR="$SCRIPT_DIR/../shared/lib"

pass=0; fail=0

_pass() { printf 'PASS  %s\n' "$1"; pass=$(( pass + 1 )); }
_fail() { printf 'FAIL  %s: %s\n' "$1" "$2"; fail=$(( fail + 1 )); }

# _check_bare_name <label> <lib-file>
# Sources <lib-file> alone (without wavemill-common.sh) with both TOOLS_DIR
# and WAVEMILL_INSTALL_DIR unset.  Stubs node to print the first argument,
# calls wavemill_run_tool with a bare tool name, and verifies the resolved
# path is absolute and points into the repository's tools/ directory.
_check_bare_name() {
  local label="$1" lib_file="$2"
  # Expected tools directory: shared/lib/../../tools = <repo-root>/tools
  local expected_tools_dir
  expected_tools_dir="$(cd "$LIB_DIR/../../tools" && pwd)"

  local resolved
  resolved="$(
    unset TOOLS_DIR WAVEMILL_INSTALL_DIR
    # Source only the target file; wavemill-common.sh is intentionally absent.
    source "$lib_file" 2>/dev/null || true
    # Stub node so it prints the resolved path without spawning a real process.
    node() { printf '%s\n' "$3"; }
    # wavemill_run_tool must resolve the bare name to an absolute path.
    wavemill_run_tool "fake-tool.ts" 2>/dev/null || printf 'ERROR\n'
  )"

  if [[ "$resolved" == "$expected_tools_dir/fake-tool.ts" ]]; then
    _pass "$label"
  elif [[ "$resolved" == "ERROR" || -z "$resolved" ]]; then
    _fail "$label" "wavemill_run_tool returned empty or error (tool path not resolved)"
  else
    _fail "$label" "expected $expected_tools_dir/fake-tool.ts, got: $resolved"
  fi
}

# _check_alone <label> <lib-file>
# Sources <lib-file> alone and verifies wavemill_run_tool is defined.
_check_alone() {
  local label="$1" lib_file="$2"
  local defined
  defined="$(
    source "$lib_file" 2>/dev/null || true
    declare -F wavemill_run_tool >/dev/null 2>&1 && printf 'yes\n' || printf 'no\n'
  )"
  if [[ "$defined" == "yes" ]]; then
    _pass "$label"
  else
    _fail "$label" "wavemill_run_tool not defined after sourcing $lib_file alone"
  fi
}

# _check_stub_wins <label> <lib-file>
# Defines a wavemill_run_tool stub BEFORE sourcing <lib-file>, then verifies
# the stub still wins (the declare -F guard does not overwrite it).
_check_stub_wins() {
  local label="$1" lib_file="$2"
  local result
  result="$(
    wavemill_run_tool() { printf 'stub\n'; }
    source "$lib_file" 2>/dev/null || true
    wavemill_run_tool
  )"
  if [[ "$result" == "stub" ]]; then
    _pass "$label"
  else
    _fail "$label" "expected stub to win, got: $result"
  fi
}

# --- agent-adapters.sh ---
_check_alone       "agent-adapters: wavemill_run_tool defined alone" "$LIB_DIR/agent-adapters.sh"
_check_bare_name   "agent-adapters: bare name resolves before wavemill-common" "$LIB_DIR/agent-adapters.sh"
_check_stub_wins   "agent-adapters: stub defined before source wins" "$LIB_DIR/agent-adapters.sh"

# --- deps-drift.sh ---
_check_alone       "deps-drift: wavemill_run_tool defined alone" "$LIB_DIR/deps-drift.sh"
_check_bare_name   "deps-drift: bare name resolves before wavemill-common" "$LIB_DIR/deps-drift.sh"
_check_stub_wins   "deps-drift: stub defined before source wins" "$LIB_DIR/deps-drift.sh"

# --- task-progress.sh ---
_check_alone       "task-progress: wavemill_run_tool defined alone" "$LIB_DIR/task-progress.sh"
_check_bare_name   "task-progress: bare name resolves before wavemill-common" "$LIB_DIR/task-progress.sh"
_check_stub_wins   "task-progress: stub defined before source wins" "$LIB_DIR/task-progress.sh"

# --- wavemill-common.sh sources the new file ---
_check_alone       "wavemill-common: wavemill_run_tool defined alone" "$LIB_DIR/wavemill-common.sh"
_check_bare_name   "wavemill-common: bare name resolves" "$LIB_DIR/wavemill-common.sh"
_check_stub_wins   "wavemill-common: stub defined before source wins" "$LIB_DIR/wavemill-common.sh"

# --- symlink resolution (HOK-3692) ---
# Node sets import.meta.url to the real path.  When the tool is reached through
# a symlink, process.argv[1] must also be the real path so the is-main-module
# guard fires.  Test both the basename-via-symlinked-TOOLS_DIR form and the
# explicit-absolute-symlink form.

REAL_TOOLS_DIR="$(cd "$LIB_DIR/../../tools" && pwd)"
SYM_TMP="$(mktemp -d)"
trap 'rm -rf "$SYM_TMP"' EXIT

# Symlink-based TOOLS_DIR: basename form
ln -s "$REAL_TOOLS_DIR" "$SYM_TMP/tools_link"
result_basename="$(
  TOOLS_DIR="$SYM_TMP/tools_link" source "$LIB_DIR/wavemill-run-tool.sh" 2>/dev/null || true
  wavemill_run_tool "migrate-archived-stage-artifacts.ts" --help 2>/dev/null | wc -c | tr -d ' '
)"
if [[ "${result_basename:-0}" -gt 0 ]]; then
  _pass "symlinked TOOLS_DIR basename: tool produces output"
else
  _fail "symlinked TOOLS_DIR basename: tool produces output" "got ${result_basename:-0} bytes"
fi

# Explicit absolute symlink to the tool file: absolute path form
ln -s "$REAL_TOOLS_DIR/migrate-archived-stage-artifacts.ts" "$SYM_TMP/migrate-link.ts"
result_abs="$(
  source "$LIB_DIR/wavemill-run-tool.sh" 2>/dev/null || true
  wavemill_run_tool "$SYM_TMP/migrate-link.ts" --help 2>/dev/null | wc -c | tr -d ' '
)"
if [[ "${result_abs:-0}" -gt 0 ]]; then
  _pass "symlinked absolute path: tool produces output"
else
  _fail "symlinked absolute path: tool produces output" "got ${result_abs:-0} bytes"
fi

echo ""
echo "--- Results: $pass passed, $fail failed ---"
(( fail == 0 )) || exit 1
