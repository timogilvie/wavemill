#!/usr/bin/env bash
# Worktree de-duplication and per-user heavy-run admission for one repository.
# All ownership and reclamation is delegated to state-lock.sh.
#
# Scope is the current OS user by design: the mill runs under a single account,
# so the cap only has to hold across that user's worktrees, and owner-only
# directories keep the owner-to-follower result handoff out of other users'
# reach.
related_tests_default_root() {
  if [[ -n "${RELATED_TEST_COORD_ROOT:-}" ]]; then
    printf '%s\n' "$RELATED_TEST_COORD_ROOT/wavemill-related-tests"
  elif [[ -n "${TMPDIR:-}" ]]; then
    printf '%s\n' "${TMPDIR%/}/wavemill-related-tests-$(id -u)"
  else
    printf '%s\n' "/tmp/wavemill-related-tests-$(id -u)"
  fi
}

# Create (or adopt) an owner-only directory. An existing path is trusted only
# when it is a real directory owned by the current user.
related_tests_private_dir() {
  local dir="$1"
  mkdir -m 700 "$dir" 2>/dev/null || true
  if [[ -L "$dir" || ! -d "$dir" || ! -O "$dir" ]]; then
    echo "[run-related] refusing coordination directory $dir: it must be a real directory owned by the current user (set RELATED_TEST_COORD_ROOT to a private location)" >&2
    return 1
  fi
  chmod 700 "$dir"
}

related_tests_init() {
  local repo_root="$1" coord_base identity
  source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/state-lock.sh"
  coord_base="$(related_tests_default_root)"
  identity="$(git -C "$repo_root" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || git -C "$repo_root" rev-parse --show-toplevel)"
  [[ "$identity" == /* ]] || identity="$repo_root/$identity"
  identity="$(cd "$(dirname "$identity")" && pwd)/$(basename "$identity")"
  identity="$(printf '%s' "$identity" | shasum -a 256 | awk '{print $1}')"
  RELATED_COORD_ROOT="$coord_base/$identity"
  mkdir -p "$(dirname "$coord_base")"
  related_tests_private_dir "$coord_base" || return 1
  related_tests_private_dir "$RELATED_COORD_ROOT" || return 1
  related_tests_private_dir "$RELATED_COORD_ROOT/worktrees" || return 1
  related_tests_private_dir "$RELATED_COORD_ROOT/slots" || return 1
  RELATED_WORKTREE_KEY="$(git -C "$repo_root" rev-parse --show-toplevel 2>/dev/null || printf '%s' "$repo_root")"
  RELATED_WORKTREE_KEY="$(printf '%s' "$RELATED_WORKTREE_KEY" | shasum -a 256 | awk '{print $1}')"
  RELATED_WORKTREE_LOCK="$RELATED_COORD_ROOT/worktrees/$RELATED_WORKTREE_KEY.lock"
  RELATED_OWNER_RESULT="$RELATED_COORD_ROOT/worktrees/$RELATED_WORKTREE_KEY.result"
  RELATED_OWNED=0
  RELATED_SLOT_LOCK=""
  RELATED_SLOT_OWNED=0
  export RELATED_COORD_ROOT
}

# The result is a regular file in the private directory; a symlink there is
# never read as a result.
related_tests_result_ready() {
  [[ -f "$RELATED_OWNER_RESULT" && ! -L "$RELATED_OWNER_RESULT" ]]
}

related_tests_result_status_for_owner() {
  local owner="$1" result
  related_tests_result_ready || return 1
  result="$(cat "$RELATED_OWNER_RESULT" 2>/dev/null)" || return 1
  RELATED_FOLLOWER_STATUS="$(jq -r --argjson owner "$owner" \
    'if .owner == $owner and (.status | type == "number") then .status else empty end' \
    <<< "$result" 2>/dev/null)"
  [[ "$RELATED_FOLLOWER_STATUS" =~ ^[0-9]+$ ]]
}

related_tests_claim_worktree() {
  local wait_seconds="$1" deadline owner owner_pid owner_start observed_owner='' observed_owner_alive=0
  deadline=$((SECONDS + wait_seconds))
  while (( SECONDS <= deadline )); do
    if state_lock_acquire "$RELATED_WORKTREE_LOCK" 1 0 "related-test-run"; then
      # A follower only accepts a result from the specific live owner it
      # observed. A reclaimed/dead owner can leave a result behind, and a new
      # owner can acquire before this caller; neither may be followed.
      if [[ -n "$observed_owner" && "$observed_owner_alive" == 1 ]] && related_tests_result_status_for_owner "$observed_owner"; then
        # Pass the completed generation through this short-lived follower
        # ownership so other waiters that observed us also receive the same
        # result rather than starting a duplicate run.
        RELATED_OWNED=1
        related_tests_publish_status "$RELATED_FOLLOWER_STATUS"
        state_lock_release "$RELATED_WORKTREE_LOCK" || true
        RELATED_OWNED=0
        echo "[run-related] followed the existing worktree run (exit $RELATED_FOLLOWER_STATUS)"
        return 2
      fi
      RELATED_OWNED=1
      # A result belongs to exactly one owner generation. Remove a previous
      # result before this owner starts so an interrupted owner cannot let a
      # follower mistake yesterday's status for its own.
      rm -f "$RELATED_OWNER_RESULT"
      return 0
    fi
    if [[ -f "$RELATED_WORKTREE_LOCK/owner.json" ]]; then
      owner="$(cat "$RELATED_WORKTREE_LOCK/owner.json" 2>/dev/null || true)"
      owner_pid="$(jq -r '.pid // empty' <<< "$owner" 2>/dev/null || true)"
      owner_start="$(jq -r '.processStartTime // empty' <<< "$owner" 2>/dev/null || true)"
      observed_owner="$owner"
      observed_owner_alive=0
      if [[ -n "$owner_pid" ]] && process_identity_alive "$owner_pid" "$owner_start"; then
        observed_owner_alive=1
      fi
      while [[ -n "$owner_pid" ]] && process_identity_alive "$owner_pid" "$owner_start" && (( SECONDS <= deadline )); do sleep 0.2; done
    fi
    sleep 0.2
  done
  echo "[run-related] timed out waiting for this worktree's test run" >&2
  return 1
}

related_tests_acquire_heavy_slot() {
  local limit="$1" wait_seconds="$2" i deadline
  deadline=$((SECONDS + wait_seconds))
  while (( SECONDS <= deadline )); do
    for ((i=1; i<=limit; i++)); do
      RELATED_SLOT_LOCK="$RELATED_COORD_ROOT/slots/$i.lock"
      if state_lock_acquire "$RELATED_SLOT_LOCK" 1 0 "related-test-heavy-slot"; then
        RELATED_SLOT_OWNED=1
        return 0
      fi
    done
    sleep 0.2
  done
  echo "[run-related] timed out waiting for a heavy-test slot" >&2
  return 1
}

related_tests_finish() {
  local status="$1"
  if [[ "$RELATED_OWNED" == 1 ]]; then
    state_lock_release "$RELATED_WORKTREE_LOCK" || true
    RELATED_OWNED=0
  fi
  if [[ "$RELATED_SLOT_OWNED" == 1 ]]; then
    state_lock_release "$RELATED_SLOT_LOCK" || true
    RELATED_SLOT_OWNED=0
  fi
}

related_tests_publish_status() {
  if [[ "${RELATED_OWNED:-0}" == 1 ]]; then
    # Rename into place so an existing path is replaced, never written through.
    local staged
    staged="$(mktemp "$RELATED_OWNER_RESULT.XXXXXX")"
    jq -cn --argjson owner "$(cat "$RELATED_WORKTREE_LOCK/owner.json")" --argjson status "$1" \
      '{owner:$owner,status:$status}' > "$staged"
    mv -f "$staged" "$RELATED_OWNER_RESULT"
    RELATED_COMPLETED=1
  fi
}
