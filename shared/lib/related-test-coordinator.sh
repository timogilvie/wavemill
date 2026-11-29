#!/usr/bin/env bash
# Worktree de-duplication and repository/host heavy-run admission.
# All ownership and reclamation is delegated to state-lock.sh.
related_tests_init() {
  # The default is deliberately host-wide rather than XDG_RUNTIME_DIR/TMPDIR:
  # those locations are commonly per-user and would split the host cap.
  local repo_root="$1" runtime_root="${RELATED_TEST_COORD_ROOT:-/tmp}" identity
  source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/state-lock.sh"
  identity="$(git -C "$repo_root" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || git -C "$repo_root" rev-parse --show-toplevel)"
  [[ "$identity" == /* ]] || identity="$repo_root/$identity"
  identity="$(cd "$(dirname "$identity")" && pwd)/$(basename "$identity")"
  identity="$(printf '%s' "$identity" | shasum -a 256 | awk '{print $1}')"
  RELATED_COORD_ROOT="$runtime_root/wavemill-related-tests/$identity"
  # The coordinator is deliberately shared across all worktrees on a host.
  # Make every level explicitly sticky/world-writable instead of inheriting a
  # caller's umask: a root made by one OS user must admit another user's
  # worktree without allowing either user to remove the other's entries.
  mkdir -p "$runtime_root/wavemill-related-tests" "$RELATED_COORD_ROOT/worktrees" "$RELATED_COORD_ROOT/slots"
  chmod 1777 "$runtime_root/wavemill-related-tests" "$RELATED_COORD_ROOT" "$RELATED_COORD_ROOT/worktrees" "$RELATED_COORD_ROOT/slots"
  RELATED_WORKTREE_KEY="$(git -C "$repo_root" rev-parse --show-toplevel 2>/dev/null || printf '%s' "$repo_root")"
  RELATED_WORKTREE_KEY="$(printf '%s' "$RELATED_WORKTREE_KEY" | shasum -a 256 | awk '{print $1}')"
  RELATED_WORKTREE_LOCK="$RELATED_COORD_ROOT/worktrees/$RELATED_WORKTREE_KEY.lock"
  RELATED_OWNER_RESULT="$RELATED_COORD_ROOT/worktrees/$RELATED_WORKTREE_KEY.result"
  RELATED_OWNED=0
  RELATED_SLOT_LOCK=""
  RELATED_SLOT_OWNED=0
  export RELATED_COORD_ROOT
}

related_tests_claim_worktree() {
  local wait_seconds="$1" deadline owner_pid observed_owner=0
  deadline=$((SECONDS + wait_seconds))
  while (( SECONDS <= deadline )); do
    # Once this caller has observed an owner, its published result wins over a
    # new claim. This closes the release/result handoff race: the owner writes
    # the result before releasing its lock, but a follower can otherwise miss
    # both the failed claim and the disappearing owner.json and start again.
    if (( observed_owner )) && [[ -f "$RELATED_OWNER_RESULT" ]]; then
      RELATED_FOLLOWER_STATUS="$(cat "$RELATED_OWNER_RESULT")"
      echo "[run-related] followed the existing worktree run (exit $RELATED_FOLLOWER_STATUS)"
      return 2
    fi
    if state_lock_acquire "$RELATED_WORKTREE_LOCK" 1 0 "related-test-run"; then
      # The previous owner can publish and release after the result check
      # above. Re-check while holding the lock before clearing its handoff.
      if (( observed_owner )) && [[ -f "$RELATED_OWNER_RESULT" ]]; then
        RELATED_FOLLOWER_STATUS="$(cat "$RELATED_OWNER_RESULT")"
        state_lock_release "$RELATED_WORKTREE_LOCK" || true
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
    observed_owner=1
    if [[ -f "$RELATED_WORKTREE_LOCK/owner.json" ]]; then
      owner="$(cat "$RELATED_WORKTREE_LOCK/owner.json" 2>/dev/null || true)"
      owner_pid="$(jq -r '.pid // empty' <<< "$owner" 2>/dev/null || true)"
      owner_start="$(jq -r '.processStartTime // empty' <<< "$owner" 2>/dev/null || true)"
      while [[ -n "$owner_pid" ]] && process_identity_alive "$owner_pid" "$owner_start" && (( SECONDS <= deadline )); do sleep 0.2; done
      if [[ ! -e "$RELATED_WORKTREE_LOCK" && -f "$RELATED_OWNER_RESULT" ]]; then
        RELATED_FOLLOWER_STATUS="$(cat "$RELATED_OWNER_RESULT")"
        echo "[run-related] followed the existing worktree run (exit $RELATED_FOLLOWER_STATUS)"
        return 2
      fi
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
    printf '%s\n' "$1" > "$RELATED_OWNER_RESULT"
    RELATED_COMPLETED=1
  fi
}
