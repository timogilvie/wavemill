#!/usr/bin/env bash
# protects: an unrecognized Codex "Folder access … Trust this folder?" screen
# parking a launch for its whole retry budget (HOK-3442, 2026-12-18: ~60
# minutes and 2 of 3 retries lost before an operator noticed the pane).
#
# agent_codex_start_precondition_flags is the one seam that trusts the launch
# cwd + git common root for Codex and folds in the two CLI flags every
# unattended Codex launch already needs
# (--dangerously-bypass-approvals-and-sandbox, --no-daemon). Exercises the
# function directly: its output is a flag string embedded at build time into
# both agent_launch_autonomous and agent_launch_interactive's codex branches.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

PASS=0
FAIL=0
pass() { echo "  PASS  $1"; PASS=$((PASS + 1)); }
fail() { echo "  FAIL  $1: ${2:-}"; FAIL=$((FAIL + 1)); }

TEST_TMP="$(cd "$(mktemp -d)" && pwd -P)"
trap 'rm -rf "$TEST_TMP"' EXIT

# shellcheck disable=SC1091
source "$REPO_ROOT/shared/lib/agent-adapters.sh"

echo ""
echo "=== trust flags for a plain repo (cwd == git common root) ==="
repo="$TEST_TMP/repo"
mkdir -p "$repo"
(cd "$repo" && git init -q && git -c user.email=t@t.com -c user.name=t commit -q --allow-empty -m init)

agent_codex_supports_no_daemon() { return 0; }
flags="$(agent_codex_start_precondition_flags "$repo" "")"

if [[ "$flags" == *" --dangerously-bypass-approvals-and-sandbox"* ]]; then
  pass "bypass-approvals-and-sandbox present"
else
  fail "bypass-approvals-and-sandbox" "$flags"
fi
if [[ "$flags" == *" --no-daemon"* ]]; then
  pass "no-daemon present when the CLI advertises support"
else
  fail "no-daemon" "$flags"
fi
if [[ "$flags" == *" -c 'projects.\"$repo\".trust_level=\"trusted\"'"* ]]; then
  pass "cwd trust entry present"
else
  fail "cwd trust entry" "$flags"
fi
# Exactly one trust entry when cwd IS the git common root.
trust_count=$( { grep -o 'trust_level' <<<"$flags" || true; } | wc -l | tr -d ' ')
if [[ "$trust_count" == "1" ]]; then
  pass "exactly one trust entry when cwd is the git common root"
else
  fail "trust entry count" "expected 1, got $trust_count ($flags)"
fi

echo ""
echo "=== trust flags for a worktree (cwd != git common root) ==="
git -C "$repo" worktree add -q "$TEST_TMP/wt" -b wt-branch >/dev/null 2>&1
wt="$TEST_TMP/wt"
flags="$(agent_codex_start_precondition_flags "$wt" "")"
if [[ "$flags" == *" -c 'projects.\"$wt\".trust_level=\"trusted\"'"* ]] \
  && [[ "$flags" == *" -c 'projects.\"$repo\".trust_level=\"trusted\"'"* ]]; then
  pass "both the worktree and the git common root are trusted"
else
  fail "worktree + common-root trust" "$flags"
fi

echo ""
echo "=== --no-daemon omitted when the installed CLI does not support it ==="
agent_codex_supports_no_daemon() { return 1; }
flags="$(agent_codex_start_precondition_flags "$repo" "")"
if [[ "$flags" != *" --no-daemon"* ]]; then
  pass "no-daemon omitted"
else
  fail "no-daemon should be omitted" "$flags"
fi
agent_codex_supports_no_daemon() { return 0; }

echo ""
echo "=== idempotent: a flag the caller already set is never duplicated ==="
flags="$(agent_codex_start_precondition_flags "$repo" " --dangerously-bypass-approvals-and-sandbox --no-daemon")"
bypass_count=$( { grep -o -- '--dangerously-bypass-approvals-and-sandbox' <<<"$flags" || true; } | wc -l | tr -d ' ')
daemon_count=$( { grep -o -- '--no-daemon' <<<"$flags" || true; } | wc -l | tr -d ' ')
if [[ "$bypass_count" == "0" ]]; then
  pass "bypass-approvals-and-sandbox not duplicated"
else
  fail "bypass-approvals-and-sandbox duplicated" "$flags"
fi
if [[ "$daemon_count" == "0" ]]; then
  pass "no-daemon not duplicated"
else
  fail "no-daemon duplicated" "$flags"
fi
# Trust flags are always (re-)emitted — idempotency only guards the two
# literal CLI switches, not the per-launch trust directives.
if [[ "$flags" == *"trust_level"* ]]; then
  pass "trust directive still emitted alongside already-set flags"
else
  fail "trust directive missing" "$flags"
fi

echo ""
echo "=== no cwd: trust is skipped but the CLI flags still land ==="
flags="$(agent_codex_start_precondition_flags "" "")"
if [[ "$flags" != *"trust_level"* ]]; then
  pass "no trust directive without a cwd"
else
  fail "trust directive without a cwd" "$flags"
fi
if [[ "$flags" == *" --dangerously-bypass-approvals-and-sandbox"* ]]; then
  pass "CLI flags still present without a cwd"
else
  fail "CLI flags missing without a cwd" "$flags"
fi

echo ""
echo "--- Results: $PASS passed, $FAIL failed ---"
[[ "$FAIL" -eq 0 ]]
