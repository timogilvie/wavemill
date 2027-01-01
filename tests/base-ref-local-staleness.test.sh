#!/usr/bin/env bash
# Tests for the HOK-3749 fast-forward behaviour in
# wavemill_base_ref_local_staleness_json: clean-behind, dirty-conflicting,
# dirty-non-conflicting, diverged, ahead, and checked-out-elsewhere.
#
# Uses only mkdtemp repositories; never touches tracked files (HOK-3157).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
COMMON="$REPO_ROOT/shared/lib/wavemill-common.sh"

PASS=0
FAIL=0
pass() { echo "  PASS  $1"; PASS=$((PASS + 1)); }
fail() { echo "  FAIL  $1"; FAIL=$((FAIL + 1)); }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

git_env() { GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t "$@"; }

# Create a bare origin and two clones: INSTALL_DIR (the "install checkout") and
# PUSH_DIR (used to advance origin).
setup_repos() {
  rm -rf "$TMP/origin.git" "$TMP/install" "$TMP/push"

  git init --bare -q -b auto/integration "$TMP/origin.git"

  # Seed origin with an initial commit.
  git_env git clone -q "$TMP/origin.git" "$TMP/push"
  (
    cd "$TMP/push"
    echo "initial" > shared-file.txt
    git_env git add shared-file.txt
    git_env git commit -q -m "initial"
    git_env git push -q origin HEAD:auto/integration
  )

  # Create the install checkout with auto/integration checked out.
  git_env git clone -q "$TMP/origin.git" "$TMP/install"
  git_env git -C "$TMP/install" checkout -q auto/integration
  git_env git -C "$TMP/install" fetch -q origin "auto/integration:auto/integration" 2>/dev/null || true
}

# Advance origin by N commits, touching CHANGED_FILE.
advance_origin() {
  local n="${1:-1}" changed_file="${2:-shared-file.txt}"
  (
    cd "$TMP/push"
    git_env git fetch -q origin
    git_env git checkout -q auto/integration
    git_env git reset -q --hard "origin/auto/integration"
    local i
    for i in $(seq 1 "$n"); do
      echo "step-$i" >> "$changed_file"
      git_env git add "$changed_file"
      git_env git commit -q -m "advance $i"
    done
    git_env git push -q origin auto/integration
  )
  # Bring the install's remote ref up to date.
  git_env git -C "$TMP/install" fetch -q origin
}

# Call wavemill_base_ref_local_staleness_json in a subshell.
run_staleness() {
  local branch="${1:-auto/integration}" fetch_ok="${2:-true}" resolved_ref="${3:-}"
  (
    source "$COMMON"
    export REPO_DIR="$TMP/install"
    export WAVEMILL_INSTALL_DIR="$TMP/install"
    wavemill_base_ref_local_staleness_json "$branch" "$fetch_ok" "$resolved_ref"
  )
}

echo "=== Base Ref Local Staleness — ff / refuse / diverged cases (HOK-3749) ==="

# ─── Case 1: clean behind → ff applied, HEAD advances ─────────────────────────
setup_repos
advance_origin 2
pre_origin="$(git -C "$TMP/install" rev-parse refs/remotes/origin/auto/integration)"
json="$(run_staleness auto/integration true)"
post_head="$(git -C "$TMP/install" rev-parse HEAD)"
if [[ "$(jq -r '.localFastForwarded' <<<"$json")" == "true" ]] \
  && [[ "$(jq -r '.localBehindOrigin' <<<"$json")" == "0" ]] \
  && [[ "$post_head" == "$pre_origin" ]]; then
  pass "case 1: clean behind → ff applied, HEAD == origin tip"
else
  fail "case 1: expected ff=true behind=0 head==origin, got ff=$(jq -r '.localFastForwarded' <<<"$json") behind=$(jq -r '.localBehindOrigin' <<<"$json") head=$post_head origin=$pre_origin"
fi

# ─── Case 2: uncommitted conflicting edit → ff refused, HEAD and edit preserved
setup_repos
advance_origin 2
echo "operator conflict" > "$TMP/install/shared-file.txt"
pre_head="$(git -C "$TMP/install" rev-parse HEAD)"
json="$(run_staleness auto/integration true)"
post_head="$(git -C "$TMP/install" rev-parse HEAD)"
if [[ "$(jq -r '.localFastForwarded' <<<"$json")" == "false" ]] \
  && [[ "$(jq -r '.localBehindOrigin' <<<"$json")" == "2" ]] \
  && [[ "$post_head" == "$pre_head" ]] \
  && [[ "$(cat "$TMP/install/shared-file.txt")" == "operator conflict" ]]; then
  pass "case 2: conflicting uncommitted edit → ff refused, HEAD and edit unchanged"
else
  fail "case 2: expected ff=false behind=2 head==pre edit preserved, got ff=$(jq -r '.localFastForwarded' <<<"$json") behind=$(jq -r '.localBehindOrigin' <<<"$json") head=$post_head pre=$pre_head edit=$(cat "$TMP/install/shared-file.txt" 2>/dev/null)"
fi

# ─── Case 3: uncommitted non-conflicting edit → ff applied, unrelated file kept
setup_repos
advance_origin 2
echo "operator notes" > "$TMP/install/notes.txt"
json="$(run_staleness auto/integration true)"
if [[ "$(jq -r '.localFastForwarded' <<<"$json")" == "true" ]] \
  && [[ "$(cat "$TMP/install/notes.txt")" == "operator notes" ]]; then
  pass "case 3: non-conflicting uncommitted edit → ff applied, unrelated file preserved"
else
  fail "case 3: expected ff=true notes=preserved, got ff=$(jq -r '.localFastForwarded' <<<"$json") notes=$(cat "$TMP/install/notes.txt" 2>/dev/null)"
fi

# ─── Case 4: diverged (local ahead 1, behind 1) → not applicable ──────────────
setup_repos
advance_origin 1
# Add a local commit that doesn't exist on origin.
(
  cd "$TMP/install"
  echo "local change" > local-only.txt
  git_env git add local-only.txt
  git_env git commit -q -m "local divergence"
)
pre_head="$(git -C "$TMP/install" rev-parse HEAD)"
json="$(run_staleness auto/integration true)"
post_head="$(git -C "$TMP/install" rev-parse HEAD)"
if [[ "$(jq -r '.localFastForwarded' <<<"$json")" == "false" ]] \
  && [[ "$(jq -r '.localAheadOfOrigin' <<<"$json")" == "1" ]] \
  && [[ "$(jq -r '.localBehindOrigin' <<<"$json")" == "1" ]] \
  && [[ "$post_head" == "$pre_head" ]]; then
  pass "case 4: diverged → ff not applied, HEAD unchanged"
else
  fail "case 4: expected ff=false ahead=1 behind=1 head==pre, got ff=$(jq -r '.localFastForwarded' <<<"$json") ahead=$(jq -r '.localAheadOfOrigin' <<<"$json") behind=$(jq -r '.localBehindOrigin' <<<"$json") head=$post_head pre=$pre_head"
fi

# ─── Case 5: local ahead of origin → not applicable ───────────────────────────
setup_repos
(
  cd "$TMP/install"
  echo "local ahead" > local-only.txt
  git_env git add local-only.txt
  git_env git commit -q -m "local ahead"
)
pre_head="$(git -C "$TMP/install" rev-parse HEAD)"
json="$(run_staleness auto/integration true)"
post_head="$(git -C "$TMP/install" rev-parse HEAD)"
if [[ "$(jq -r '.localFastForwarded' <<<"$json")" == "false" ]] \
  && [[ "$(jq -r '.localAheadOfOrigin' <<<"$json")" == "1" ]] \
  && [[ "$post_head" == "$pre_head" ]]; then
  pass "case 5: local ahead of origin → ff not applied"
else
  fail "case 5: expected ff=false ahead=1 head==pre, got ff=$(jq -r '.localFastForwarded' <<<"$json") ahead=$(jq -r '.localAheadOfOrigin' <<<"$json") head=$post_head pre=$pre_head"
fi

# ─── Case 6: base branch checked out in a different worktree (not the install)
# → install path does not match; existing update-ref path is used instead ──────
setup_repos
advance_origin 2
# Create a second checkout (non-install) with auto/integration checked out.
OTHER="$TMP/other"
git_env git clone -q "$TMP/origin.git" "$OTHER"
git_env git -C "$OTHER" checkout -q auto/integration

pre_head_install="$(git -C "$TMP/install" rev-parse HEAD)"
# Run with WAVEMILL_INSTALL_DIR pointing to OTHER but REPO_DIR = install.
json="$(
  source "$COMMON"
  export REPO_DIR="$TMP/install"
  export WAVEMILL_INSTALL_DIR="$OTHER"
  wavemill_base_ref_local_staleness_json auto/integration true
)"
post_head_install="$(git -C "$TMP/install" rev-parse HEAD)"
# Since the install dir does NOT match the checkout path ($OTHER), the branch is
# considered "checked out elsewhere", so neither the merge nor the update-ref
# path runs (branch is checked out).
if [[ "$(jq -r '.localFastForwarded' <<<"$json")" == "false" ]] \
  && [[ "$(jq -r '.localBehindOrigin' <<<"$json")" == "2" ]] \
  && [[ "$post_head_install" == "$pre_head_install" ]]; then
  pass "case 6: branch checked out in non-install worktree → neither ff nor update-ref"
else
  fail "case 6: expected ff=false behind=2 head==pre, got ff=$(jq -r '.localFastForwarded' <<<"$json") behind=$(jq -r '.localBehindOrigin' <<<"$json") head=$post_head_install pre=$pre_head_install"
fi

# ─── Case 7: fetch_ok=false → no ff attempted ─────────────────────────────────
setup_repos
advance_origin 2
pre_head="$(git -C "$TMP/install" rev-parse HEAD)"
json="$(run_staleness auto/integration false)"
post_head="$(git -C "$TMP/install" rev-parse HEAD)"
if [[ "$(jq -r '.localFastForwarded' <<<"$json")" == "false" ]] \
  && [[ "$post_head" == "$pre_head" ]]; then
  pass "case 7: fetch_ok=false → no ff attempted, HEAD unchanged"
else
  fail "case 7: expected ff=false head==pre, got ff=$(jq -r '.localFastForwarded' <<<"$json") head=$post_head pre=$pre_head"
fi

echo ""
echo "Results: $PASS passed, $FAIL failed"
[[ $FAIL -eq 0 ]]
