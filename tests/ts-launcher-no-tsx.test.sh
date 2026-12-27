#!/usr/bin/env bash
# HOK-3692: wavemill_run_tool uses plain node --experimental-strip-types; tsx
# is never required. Tests run from a temp directory that has no node_modules/tsx.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

PASS=0
FAIL=0

pass() { echo "  PASS  $1"; PASS=$((PASS + 1)); }
fail() { echo "  FAIL  $1"; FAIL=$((FAIL + 1)); }

check_eq() {
  local name="$1" expected="$2" actual="$3"
  if [[ "$expected" == "$actual" ]]; then
    pass "$name"
  else
    echo "    expected: $(printf '%q' "$expected")"
    echo "    actual:   $(printf '%q' "$actual")"
    fail "$name"
  fi
}

check_contains() {
  local name="$1" haystack="$2" needle="$3"
  if [[ "$haystack" == *"$needle"* ]]; then
    pass "$name"
  else
    echo "    missing: $needle"
    echo "    in:      $haystack"
    fail "$name"
  fi
}

# ---------------------------------------------------------------------------
# Setup: a temp dir that has no node_modules/tsx installed — simulates a
# consumer repo environment.
# ---------------------------------------------------------------------------
TMP_DIR="$(mktemp -d -t wm-ts-launcher-XXXXXX)"
trap 'rm -rf "$TMP_DIR"' EXIT

FIXTURE_TOOLS="$TMP_DIR/tools"
mkdir -p "$FIXTURE_TOOLS"

# A minimal tool that prints "hello" to stdout.
cat > "$FIXTURE_TOOLS/say-hello.ts" <<'TS'
process.stdout.write('hello\n');
TS

# A tool that writes to stderr and exits non-zero.
cat > "$FIXTURE_TOOLS/fail-with-stderr.ts" <<'TS'
process.stderr.write('from-stderr\n');
process.exit(42);
TS

# ---------------------------------------------------------------------------
# Test 1: wavemill_run_tool resolves by basename and succeeds
# ---------------------------------------------------------------------------
actual="$(
  export WAVEMILL_INSTALL_DIR="$REPO_DIR"
  export TOOLS_DIR="$FIXTURE_TOOLS"
  cd "$TMP_DIR"
  source "$REPO_DIR/shared/lib/wavemill-common.sh"
  wavemill_run_tool "say-hello.ts"
)"
check_eq "basename tool runs and returns stdout" "hello" "$actual"

# ---------------------------------------------------------------------------
# Test 2: tool exit code propagates to caller
# ---------------------------------------------------------------------------
rc=0
(
  export WAVEMILL_INSTALL_DIR="$REPO_DIR"
  export TOOLS_DIR="$FIXTURE_TOOLS"
  cd "$TMP_DIR"
  source "$REPO_DIR/shared/lib/wavemill-common.sh"
  wavemill_run_tool "fail-with-stderr.ts" 2>/dev/null
) || rc=$?
check_eq "non-zero exit code propagates" "42" "$rc"

# ---------------------------------------------------------------------------
# Test 3: tool stderr reaches caller
# ---------------------------------------------------------------------------
stderr_out="$(
  export WAVEMILL_INSTALL_DIR="$REPO_DIR"
  export TOOLS_DIR="$FIXTURE_TOOLS"
  cd "$TMP_DIR"
  source "$REPO_DIR/shared/lib/wavemill-common.sh"
  wavemill_run_tool "fail-with-stderr.ts" 2>&1 || true
)"
check_contains "tool stderr reaches caller" "$stderr_out" "from-stderr"

# ---------------------------------------------------------------------------
# Test 4: wavemill_run_tool works from a subdirectory with no local tsx
# ---------------------------------------------------------------------------
SUBDIR="$TMP_DIR/subdir"
mkdir -p "$SUBDIR"
# Confirm no tsx available in this directory
actual="$(
  export WAVEMILL_INSTALL_DIR="$REPO_DIR"
  export TOOLS_DIR="$FIXTURE_TOOLS"
  cd "$SUBDIR"
  source "$REPO_DIR/shared/lib/wavemill-common.sh"
  wavemill_run_tool "say-hello.ts"
)"
check_eq "tool runs from subdirectory without local tsx" "hello" "$actual"

# ---------------------------------------------------------------------------
# Test 5: declare -F guard — re-sourcing wavemill-common.sh does not
#          overwrite a test-provided wavemill_run_tool stub
# ---------------------------------------------------------------------------
stub_called=0
stub_output="$(
  export WAVEMILL_INSTALL_DIR="$REPO_DIR"
  export TOOLS_DIR="$FIXTURE_TOOLS"
  wavemill_run_tool() { echo "stub"; }
  source "$REPO_DIR/shared/lib/wavemill-common.sh"  # re-source: guard must fire
  wavemill_run_tool "say-hello.ts"
)"
check_eq "declare -F guard: re-source does not overwrite stub" "stub" "$stub_output"

# ---------------------------------------------------------------------------
# Test 6 (REQ-F4): tool launch does not shell out to npx. A fake npx on PATH
# records any invocation and exits 99; after running wavemill_run_tool the
# record file must stay empty, proving plain node is the only launcher.
# ---------------------------------------------------------------------------
FAKE_BIN="$TMP_DIR/fake-bin"
mkdir -p "$FAKE_BIN"
NPX_RECORD="$TMP_DIR/npx-calls.log"
: > "$NPX_RECORD"
cat > "$FAKE_BIN/npx" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$NPX_RECORD"
exit 99
EOF
chmod +x "$FAKE_BIN/npx"

actual="$(
  export WAVEMILL_INSTALL_DIR="$REPO_DIR"
  export TOOLS_DIR="$FIXTURE_TOOLS"
  export PATH="$FAKE_BIN:$PATH"
  cd "$TMP_DIR"
  source "$REPO_DIR/shared/lib/wavemill-common.sh"
  wavemill_run_tool "say-hello.ts"
)"
check_eq "tool launch succeeds with npx trap on PATH" "hello" "$actual"
npx_lines="$(wc -l < "$NPX_RECORD" | tr -d ' ')"
check_eq "npx on PATH is never invoked by wavemill_run_tool" "0" "$npx_lines"

# ---------------------------------------------------------------------------
# Test 7 (REQ-F5): CWD is preserved across wavemill_run_tool. Create a tool
# that prints process.cwd() and run it from a dedicated subdirectory; the
# reported cwd must match the caller's cwd (launch must not chdir).
# ---------------------------------------------------------------------------
cat > "$FIXTURE_TOOLS/print-cwd.ts" <<'TS'
process.stdout.write(process.cwd() + '\n');
TS

CWD_PRESERVE_DIR="$TMP_DIR/worktree-cwd"
mkdir -p "$CWD_PRESERVE_DIR"
expected_cwd="$(cd "$CWD_PRESERVE_DIR" && pwd)"
actual_cwd="$(
  export WAVEMILL_INSTALL_DIR="$REPO_DIR"
  export TOOLS_DIR="$FIXTURE_TOOLS"
  cd "$CWD_PRESERVE_DIR"
  source "$REPO_DIR/shared/lib/wavemill-common.sh"
  wavemill_run_tool "print-cwd.ts"
)"
check_eq "tool inherits caller's CWD (no chdir in launcher)" "$expected_cwd" "$actual_cwd"

# ---------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------
echo ""
echo "Results: $PASS passed, $FAIL failed"
[[ $FAIL -eq 0 ]]
