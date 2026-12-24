#!/usr/bin/env bash
# Self-test for tests/run-related.sh.
#
# Builds a mktemp fake repo with:
#   - a tiny TS graph (a.ts imports b.ts; tests/a.test.ts imports a.ts)
#   - a tiny shell dep tree (lib.sh sourced by tests/lib.test.sh)
#
# Then exercises --list, --dry-run, mill-core journey selection (smoke +
# changed journeys, --all-journeys, --no-journeys), execution coordination,
# the selector's local time budget, diff-scoped shell function hits, and the
# [FAIL] truncation path. All writes go to the mktemp tree (no tracked
# repo paths), satisfying the HOK-3157 tracked-tree guard.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
RUN_RELATED="$REPO_ROOT/tests/run-related.sh"

PASS=0
FAIL=0

pass() { echo "  PASS  $1"; PASS=$((PASS + 1)); }
fail() { echo "  FAIL  $1 — $2"; FAIL=$((FAIL + 1)); }

TMP="$(mktemp -d "${TMPDIR:-/tmp}/wm-run-related-test.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

FAKE_REPO="$TMP/repo"
mkdir -p "$FAKE_REPO/shared/lib" "$FAKE_REPO/tools/related-tests" "$FAKE_REPO/tests" "$FAKE_REPO/tests/fakes"
git -C "$FAKE_REPO" init -q

# TS graph: a.ts imports b.ts; tests/a.test.ts imports a.ts
cat > "$FAKE_REPO/shared/lib/b.ts" <<'EOF'
export const b = 1;
EOF
cat > "$FAKE_REPO/shared/lib/a.ts" <<'EOF'
import { b } from './b.ts';
export const a = b + 1;
EOF
cat > "$FAKE_REPO/tests/a.test.ts" <<'EOF'
import assert from 'node:assert/strict';
import { a } from '../shared/lib/a.ts';
import { test } from 'node:test';
test('a', () => { assert.equal(a, 2); });
EOF

# Shell dep: lib.sh sourced by tests/lib.test.sh
cat > "$FAKE_REPO/shared/lib/lib.sh" <<'EOF'
#!/usr/bin/env bash
mylib_helper_fn() { echo "mylib: $1"; }
EOF
cat > "$FAKE_REPO/tests/lib.test.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
# shellcheck source=/dev/null
source "$(dirname "$0")/../shared/lib/lib.sh"
mylib_helper_fn "hello"
EOF
chmod +x "$FAKE_REPO/tests/lib.test.sh"

# No registration files: the selector discovers suite membership from the
# test files themselves (shared/lib/test-discovery.ts, HOK-3466).
# Install a minimal set of tooling the real selector will shell out to:
# we invoke the real repo's `node tools/related-tests/select.ts`, but we
# override the diff with positional files and WAVEMILL_RUN_RELATED_SCAN_ROOTS
# so the scan only sees our fake tree.
cp "$REPO_ROOT/tools/related-tests/select.ts" "$FAKE_REPO/tools/related-tests/"
cp "$REPO_ROOT/tools/related-tests/select-core.ts" "$FAKE_REPO/tools/related-tests/"
cp "$REPO_ROOT/tools/related-tests/build-ts-graph.ts" "$FAKE_REPO/tools/related-tests/"
cp "$REPO_ROOT/shared/lib/test-discovery.ts" "$FAKE_REPO/shared/lib/"
cp "$REPO_ROOT/tests/run-related.sh" "$FAKE_REPO/tests/"
cp "$REPO_ROOT/tests/fakes/run-limit.sh" "$FAKE_REPO/tests/fakes/"
cp "$REPO_ROOT/shared/lib/related-test-coordinator.sh" "$FAKE_REPO/shared/lib/"
cp "$REPO_ROOT/shared/lib/state-lock.sh" "$FAKE_REPO/shared/lib/"
cp "$REPO_ROOT/shared/lib/process-identity.sh" "$FAKE_REPO/shared/lib/"
chmod +x "$FAKE_REPO/tests/run-related.sh"

# Point module resolution at the real node_modules so the fake repo can resolve it.
export NODE_PATH="$REPO_ROOT/node_modules"
export RELATED_TEST_COORD_ROOT="$TMP/coord"
# Fake repos lack tools/discover-tests.ts; supply the limit directly so
# run-related.sh skips the node call (HOK-3770 added the time-limit read).
export TIME_LIMIT_OVERRIDE=300

COORD_LIB="$FAKE_REPO/shared/lib/related-test-coordinator.sh"
# GNU stat accepts -f but emits filesystem metadata rather than permissions;
# try its mode formatter first and retain the BSD form for macOS.
dir_mode() { stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1" 2>/dev/null || true; }

echo "=== coordinator directories are private to the current user ==="
# A permissive umask must not widen them.
COORD_DIRS="$(
  umask 000
  source "$COORD_LIB"
  related_tests_init "$FAKE_REPO"
  printf '%s\n' "$RELATED_TEST_COORD_ROOT/wavemill-related-tests" "$RELATED_COORD_ROOT" "$RELATED_COORD_ROOT/worktrees" "$RELATED_COORD_ROOT/slots"
)"
COORD_MODES=""
while IFS= read -r dir; do COORD_MODES+="$(dir_mode "$dir") "; done <<< "$COORD_DIRS"
if [[ "$COORD_MODES" == "700 700 700 700 " ]]; then
  pass "coordinator directories are owner-only (0700)"
else
  fail "coordinator directory permissions" "expected 700 at every level, got: $COORD_MODES"
fi

echo "=== default coordinator root is per-user ==="
mkdir -p "$TMP/user-tmp"
DEFAULT_ROOT="$(
  unset RELATED_TEST_COORD_ROOT
  export TMPDIR="$TMP/user-tmp/"
  source "$COORD_LIB"
  related_tests_init "$FAKE_REPO"
  printf '%s\n' "$RELATED_COORD_ROOT"
)"
DEFAULT_BASE="$TMP/user-tmp/wavemill-related-tests-$(id -u)"
if [[ "$(dirname "$DEFAULT_ROOT")" == "$DEFAULT_BASE" && "$(dir_mode "$DEFAULT_BASE")" == "700" ]]; then
  pass "default root is a private per-user directory under TMPDIR"
else
  fail "default root under TMPDIR" "root=$DEFAULT_ROOT mode=$(dir_mode "$DEFAULT_BASE")"
fi
# Path computation only: nothing is created outside the mktemp tree.
NO_TMPDIR_BASE="$(unset RELATED_TEST_COORD_ROOT TMPDIR; source "$COORD_LIB"; related_tests_default_root)"
if [[ "$NO_TMPDIR_BASE" == "/tmp/wavemill-related-tests-$(id -u)" ]]; then
  pass "default root without TMPDIR is keyed by the user id"
else
  fail "default root without TMPDIR" "got $NO_TMPDIR_BASE"
fi

echo "=== untrusted coordinator root is refused ==="
mkdir -p "$TMP/symlink-root" "$TMP/symlink-target"
ln -s "$TMP/symlink-target" "$TMP/symlink-root/wavemill-related-tests"
set +e
SYMLINK_OUT="$(RELATED_TEST_COORD_ROOT="$TMP/symlink-root" bash -c 'source "$1"; related_tests_init "$2"' _ "$COORD_LIB" "$FAKE_REPO" 2>&1)"
SYMLINK_RC=$?
set -e
if [[ "$SYMLINK_RC" -ne 0 ]] && grep -q 'refusing coordination directory' <<< "$SYMLINK_OUT" && [[ -z "$(ls -A "$TMP/symlink-target")" ]]; then
  pass "symlinked root is refused and its target is left untouched"
else
  fail "symlinked root" "exit=$SYMLINK_RC target=$(ls -A "$TMP/symlink-target") output=$SYMLINK_OUT"
fi
# A directory owned by another user cannot be created without privileges, so
# use an existing system directory; the check runs before any change to it.
FOREIGN_DIR=""
for candidate in /var/empty /usr/share /usr; do
  if [[ -d "$candidate" && ! -L "$candidate" && ! -O "$candidate" ]]; then FOREIGN_DIR="$candidate"; break; fi
done
if [[ "$(id -u)" -eq 0 || -z "$FOREIGN_DIR" ]]; then
  echo "  SKIP  foreign-owned root (no directory owned by another user is available)"
else
  FOREIGN_MODE_BEFORE="$(dir_mode "$FOREIGN_DIR")"
  set +e
  FOREIGN_OUT="$(bash -c 'source "$1"; related_tests_private_dir "$2"' _ "$COORD_LIB" "$FOREIGN_DIR" 2>&1)"
  FOREIGN_RC=$?
  set -e
  if [[ "$FOREIGN_RC" -ne 0 ]] && grep -q 'owned by the current user' <<< "$FOREIGN_OUT" && [[ "$(dir_mode "$FOREIGN_DIR")" == "$FOREIGN_MODE_BEFORE" ]]; then
    pass "root owned by another user is refused"
  else
    fail "foreign-owned root" "exit=$FOREIGN_RC output=$FOREIGN_OUT"
  fi
fi

echo "=== symlinked result is never read or written through ==="
set +e
RESULT_OUT="$(
  bash -c '
    set -euo pipefail
    source "$1"; related_tests_init "$2"
    printf "7\n" > "$3/planted-result"
    ln -s "$3/planted-result" "$RELATED_OWNER_RESULT"
    if related_tests_result_ready; then echo "read-through"; fi
    related_tests_claim_worktree 1
    ln -s "$3/planted-result" "$RELATED_OWNER_RESULT"
    related_tests_publish_status 0
    related_tests_finish 0
    [[ ! -L "$RELATED_OWNER_RESULT" ]] && echo "result=$(cat "$RELATED_OWNER_RESULT") planted=$(cat "$3/planted-result")"
    rm -f "$RELATED_OWNER_RESULT"
  ' _ "$COORD_LIB" "$FAKE_REPO" "$TMP" 2>&1
)"
RESULT_RC=$?
set -e
if [[ "$RESULT_RC" -eq 0 && "$RESULT_OUT" == *'"status":0}'* && "$RESULT_OUT" == *'planted=7' ]]; then
  pass "symlinked result is ignored on read and replaced on publish"
else
  fail "symlinked result" "exit=$RESULT_RC output=$RESULT_OUT"
fi

run_in_fake() {
  (
    cd "$FAKE_REPO"
    WAVEMILL_RUN_RELATED_SCAN_ROOTS="$FAKE_REPO/shared:$FAKE_REPO/tools:$FAKE_REPO/tests" \
      WAVEMILL_RUN_RELATED_FAKE_RUNNER=1 \
      bash "$FAKE_REPO/tests/run-related.sh" "$@"
  )
}

echo "=== --list surfaces TS transitive dep ==="
OUT="$(run_in_fake --list shared/lib/b.ts 2>&1 || true)"
if printf '%s\n' "$OUT" | grep -q '^tests/a\.test\.ts$'; then
  pass "TS transitive dep: changing b.ts selects tests/a.test.ts"
else
  fail "TS transitive dep" "did not find tests/a.test.ts in --list output: $OUT"
fi

echo "=== shell-dep selects tests/lib.test.sh ==="
OUT="$(run_in_fake --list shared/lib/lib.sh 2>&1 || true)"
if printf '%s\n' "$OUT" | grep -q '^tests/lib\.test\.sh$'; then
  pass "shell-dep: changing lib.sh selects tests/lib.test.sh"
else
  fail "shell-dep" "did not find tests/lib.test.sh in --list output: $OUT"
fi

echo "=== mill-core change runs only the smoke journey ==="
# protects: a mill-core edit running all ~29 journeys serially (~1h locally)
# when CI's Golden Journeys check already runs the full matrix.
mkdir -p "$FAKE_REPO/shared/lib" "$FAKE_REPO/tests/journeys"
touch "$FAKE_REPO/shared/lib/wavemill-monitor.sh"
# shared/lib/*.sh also injects __preflight__; journey assertions look only at
# the journey lines of --list.
journeys_of() { printf '%s\n' "$1" | grep '^tests/journeys/' || true; }
for j in happy-path errored-with-pr gh-lag-after-push; do
  printf '#!/usr/bin/env bash\nexit 0\n' > "$FAKE_REPO/tests/journeys/$j.journey.sh"
done
OUT="$(journeys_of "$(run_in_fake --list shared/lib/wavemill-monitor.sh 2>&1 || true)")"
if [[ "$OUT" == "tests/journeys/happy-path.journey.sh" ]]; then
  pass "mill-core: only the happy-path smoke journey selected"
else
  fail "mill-core smoke" "expected only happy-path, got: $OUT"
fi

echo "=== a changed journey is selected alongside the smoke journey ==="
# protects: an agent editing a journey not running that journey locally.
OUT="$(run_in_fake --list tests/journeys/errored-with-pr.journey.sh 2>&1 || true)"
EXPECTED=$'tests/journeys/errored-with-pr.journey.sh\ntests/journeys/happy-path.journey.sh'
if [[ "$OUT" == "$EXPECTED" ]]; then
  pass "changed journey + smoke selected, nothing else"
else
  fail "changed journey" "expected errored-with-pr + happy-path, got: $OUT"
fi

echo "=== a deleted journey is never handed to run-journeys.sh ==="
# protects: run-journeys.sh exiting 2 on an unknown name after a journey is removed.
OUT="$(journeys_of "$(run_in_fake --list shared/lib/wavemill-monitor.sh tests/journeys/removed.journey.sh 2>&1 || true)")"
if [[ "$OUT" == "tests/journeys/happy-path.journey.sh" ]]; then
  pass "deleted journey dropped"
else
  fail "deleted journey" "expected only happy-path, got: $OUT"
fi

echo "=== --all-journeys selects every journey ==="
# protects: losing the opt-in to the previous full local journey run.
OUT="$(journeys_of "$(run_in_fake --list --all-journeys shared/lib/wavemill-monitor.sh 2>&1 || true)")"
EXPECTED=$'tests/journeys/errored-with-pr.journey.sh\ntests/journeys/gh-lag-after-push.journey.sh\ntests/journeys/happy-path.journey.sh'
if [[ "$OUT" == "$EXPECTED" ]]; then
  pass "--all-journeys selects all three journeys"
else
  fail "--all-journeys" "expected all journeys, got: $OUT"
fi

echo "=== selected journeys run in one run-journeys.sh call ==="
# protects: the executor still invoking run-journeys.sh with no names (= all).
OUT="$(run_in_fake tests/journeys/errored-with-pr.journey.sh 2>&1 || true)"
if printf '%s\n' "$OUT" | grep -q '^\[run\] journeys (errored-with-pr happy-path)$'; then
  pass "executor passes the selected journey names"
else
  fail "executor names" "missing '[run] journeys (errored-with-pr happy-path)': $OUT"
fi

echo "=== non-mill-core change selects no journeys ==="
OUT="$(run_in_fake --list shared/lib/b.ts 2>&1 || true)"
if printf '%s\n' "$OUT" | grep -q 'journey'; then
  fail "non-mill-core" "journeys selected for b.ts: $OUT"
else
  pass "non-mill-core change selects no journeys"
fi

echo "=== --no-journeys suppresses journey injection ==="
OUT="$(run_in_fake --list --no-journeys shared/lib/wavemill-monitor.sh 2>&1 || true)"
if printf '%s\n' "$OUT" | grep -q 'journey'; then
  fail "--no-journeys" "found journeys despite flag: $OUT"
else
  pass "--no-journeys suppresses journeys"
fi

echo "=== --no-journeys with --all-journeys is a usage error ==="
set +e
run_in_fake --list --no-journeys --all-journeys shared/lib/wavemill-monitor.sh >/dev/null 2>&1
RC=$?
set -e
if [[ "$RC" -eq 2 ]]; then
  pass "conflicting journey flags exit 2"
else
  fail "flag conflict" "expected exit 2, got $RC"
fi

echo "=== --list output is deterministic and sorted ==="
# Add a second test file; discovery picks it up with no registration.
cat > "$FAKE_REPO/tests/z.test.ts" <<'EOF'
import assert from 'node:assert/strict';
import { b } from '../shared/lib/b.ts';
import { test } from 'node:test';
test('z', () => { assert.equal(b, 1); });
EOF
OUT1="$(run_in_fake --list shared/lib/b.ts 2>&1 || true)"
OUT2="$(run_in_fake --list shared/lib/b.ts 2>&1 || true)"
if [[ "$OUT1" == "$OUT2" ]]; then
  pass "deterministic: two --list runs match"
else
  fail "deterministic" "mismatched runs"
fi
# Sorted check: output lines are already sorted
SORTED="$(printf '%s\n' "$OUT1" | LC_ALL=C sort)"
if [[ "$OUT1" == "$SORTED" ]]; then
  pass "sorted: --list output is in ASCII order"
else
  fail "sorted" "output not sorted:\n$OUT1\n---sorted---\n$SORTED"
fi

# Remove z.test.ts (added for the sorted test) so coordinator tests see exactly
# one test file importing b.ts; the count checks below rely on a single file.
rm "$FAKE_REPO/tests/z.test.ts"

echo "=== same-worktree duplicate attaches to one execution ==="
cat > "$TMP/executor.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
echo run >> "$RELATED_TEST_COORD_ROOT/count"
sleep 1
EOF
chmod +x "$TMP/executor.sh"
set +e
(
  cd "$FAKE_REPO"
  WAVEMILL_RUN_RELATED_SCAN_ROOTS="$FAKE_REPO/shared:$FAKE_REPO/tools:$FAKE_REPO/tests" \
    RELATED_TEST_COORD_ROOT="$RELATED_TEST_COORD_ROOT" WAVEMILL_RUN_RELATED_EXECUTOR="$TMP/executor.sh" \
    bash "$FAKE_REPO/tests/run-related.sh" shared/lib/b.ts
) > "$TMP/owner.log" 2>&1 &
OWNER_PID=$!
sleep 0.25
(
  cd "$FAKE_REPO"
  WAVEMILL_RUN_RELATED_SCAN_ROOTS="$FAKE_REPO/shared:$FAKE_REPO/tools:$FAKE_REPO/tests" \
    RELATED_TEST_COORD_ROOT="$RELATED_TEST_COORD_ROOT" WAVEMILL_RUN_RELATED_EXECUTOR="$TMP/executor.sh" \
    bash "$FAKE_REPO/tests/run-related.sh" shared/lib/b.ts
) > "$TMP/follower.log" 2>&1
FOLLOWER_RC=$?
wait "$OWNER_PID"; OWNER_RC=$?
set -e
RUN_COUNT=$(wc -l < "$RELATED_TEST_COORD_ROOT/count" | tr -d ' ')
if [[ "$OWNER_RC" -eq 0 && "$FOLLOWER_RC" -eq 0 && "$RUN_COUNT" -eq 1 ]] && grep -q 'followed the existing' "$TMP/follower.log"; then
  pass "duplicate caller follows owner; one execution only"
else
  fail "same-worktree duplicate" "owner=$OWNER_RC follower=$FOLLOWER_RC executions=$RUN_COUNT"
fi

echo "=== same-worktree follower returns owner failure ==="
cat > "$TMP/failing-executor.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
echo run >> "$RELATED_TEST_COORD_ROOT/failing-count"
sleep 1
exit 1
EOF
chmod +x "$TMP/failing-executor.sh"
set +e
(
  cd "$FAKE_REPO"
  WAVEMILL_RUN_RELATED_SCAN_ROOTS="$FAKE_REPO/shared:$FAKE_REPO/tools:$FAKE_REPO/tests" \
    RELATED_TEST_COORD_ROOT="$RELATED_TEST_COORD_ROOT" WAVEMILL_RUN_RELATED_EXECUTOR="$TMP/failing-executor.sh" \
    bash "$FAKE_REPO/tests/run-related.sh" shared/lib/b.ts
) > "$TMP/failing-owner.log" 2>&1 &
OWNER_PID=$!
sleep 0.25
(
  cd "$FAKE_REPO"
  WAVEMILL_RUN_RELATED_SCAN_ROOTS="$FAKE_REPO/shared:$FAKE_REPO/tools:$FAKE_REPO/tests" \
    RELATED_TEST_COORD_ROOT="$RELATED_TEST_COORD_ROOT" WAVEMILL_RUN_RELATED_EXECUTOR="$TMP/failing-executor.sh" \
    bash "$FAKE_REPO/tests/run-related.sh" shared/lib/b.ts
) > "$TMP/failing-follower.log" 2>&1
FOLLOWER_RC=$?
wait "$OWNER_PID"; OWNER_RC=$?
set -e
RUN_COUNT=$(wc -l < "$RELATED_TEST_COORD_ROOT/failing-count" | tr -d ' ')
if [[ "$OWNER_RC" -eq 1 && "$FOLLOWER_RC" -eq 1 && "$RUN_COUNT" -eq 1 ]] && grep -q 'followed the existing.*exit 1' "$TMP/failing-follower.log"; then
  pass "duplicate caller returns failing owner result"
else
  fail "same-worktree failure propagation" "owner=$OWNER_RC follower=$FOLLOWER_RC executions=$RUN_COUNT"
fi

echo "=== stale worktree owner is reclaimed ==="
STALE_LOCK="$(source "$COORD_LIB"; related_tests_init "$FAKE_REPO"; printf '%s\n' "$RELATED_WORKTREE_LOCK")"
mkdir -p "$STALE_LOCK"
HOST_NAME="$(hostname)"
STALE_OWNER="$(printf '{"pid":999999,"processStartTime":"1","host":"%s"}' "$HOST_NAME")"
printf '%s\n' "$STALE_OWNER" > "$STALE_LOCK/owner.json"
# A stale result that is correctly bound to the dead lock owner must still
# never be followed by a caller that reclaims that lock generation.
jq -cn --argjson owner "$STALE_OWNER" --argjson status 0 '{owner:$owner,status:$status}' > "${STALE_LOCK%.lock}.result"
rm -f "$RELATED_TEST_COORD_ROOT/count"
set +e
(
  cd "$FAKE_REPO"
  WAVEMILL_RUN_RELATED_SCAN_ROOTS="$FAKE_REPO/shared:$FAKE_REPO/tools:$FAKE_REPO/tests" \
    RELATED_TEST_COORD_ROOT="$RELATED_TEST_COORD_ROOT" WAVEMILL_RUN_RELATED_EXECUTOR="$TMP/executor.sh" \
    bash "$FAKE_REPO/tests/run-related.sh" shared/lib/b.ts
) > "$TMP/stale-owner.log" 2>&1
STALE_RC=$?
set -e
if [[ "$STALE_RC" -eq 0 ]] && grep -q 'local tests passed' "$TMP/stale-owner.log" && [[ "$(wc -l < "$RELATED_TEST_COORD_ROOT/count" | tr -d ' ')" -eq 1 ]]; then
  pass "dead worktree owner is reclaimed without reusing a stale result"
else
  fail "stale worktree owner" "exit=$STALE_RC output=$(cat "$TMP/stale-owner.log")"
fi

echo "=== sibling worktrees admit only one heavy run at a time ==="
for i in $(seq 1 10); do
  printf 'import "../shared/lib/b.ts";\n' > "$FAKE_REPO/tests/heavy-$i.test.ts"
done
# Cheap weights keep all ten under the selector's local time budget.
printf '{"version":1,"defaultMs":100,"suites":{}}\n' > "$FAKE_REPO/tests/ci-test-weights.json"
git -C "$FAKE_REPO" add .
git -C "$FAKE_REPO" -c user.name=test -c user.email=test@example.invalid commit -qm fixture
FAKE_SIBLING_A="$TMP/repo-sibling-a"
FAKE_SIBLING_B="$TMP/repo-sibling-b"
git -C "$FAKE_REPO" worktree add -q -b sibling-a "$FAKE_SIBLING_A"
git -C "$FAKE_REPO" worktree add -q -b sibling-b "$FAKE_SIBLING_B"
cat > "$TMP/heavy-executor.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
coord_root="$RELATED_TEST_COORD_ROOT_BASE"
echo "$PWD $RELATED_COORD_ROOT" >> "$coord_root/heavy-roots"
while ! mkdir "$coord_root/active.lock" 2>/dev/null; do sleep 0.01; done
active=0
[[ -f "$coord_root/active" ]] && active="$(cat "$coord_root/active")"
active=$((active + 1))
printf '%s\n' "$active" > "$coord_root/active"
maximum=0
[[ -f "$coord_root/max-active" ]] && maximum="$(cat "$coord_root/max-active")"
(( active > maximum )) && printf '%s\n' "$active" > "$coord_root/max-active"
rmdir "$coord_root/active.lock"
sleep 1
while ! mkdir "$coord_root/active.lock" 2>/dev/null; do sleep 0.01; done
active="$(cat "$coord_root/active")"
printf '%s\n' "$((active - 1))" > "$coord_root/active"
rmdir "$coord_root/active.lock"
EOF
chmod +x "$TMP/heavy-executor.sh"
HEAVY_PIDS=()
for repo in "$FAKE_REPO" "$FAKE_SIBLING_A" "$FAKE_SIBLING_B"; do
  (
    cd "$repo"
    WAVEMILL_RUN_RELATED_SCAN_ROOTS="$repo/shared:$repo/tools:$repo/tests" \
    RELATED_TEST_COORD_ROOT_BASE="$RELATED_TEST_COORD_ROOT" RELATED_TEST_COORD_ROOT="$RELATED_TEST_COORD_ROOT" WAVEMILL_RUN_RELATED_EXECUTOR="$TMP/heavy-executor.sh" \
      bash "$repo/tests/run-related.sh" shared/lib/b.ts
  ) > "$TMP/heavy-$(basename "$repo").log" 2>&1 &
  HEAVY_PIDS+=("$!")
done
set +e
for pid in "${HEAVY_PIDS[@]}"; do wait "$pid" || HEAVY_FAILURE=1; done
set -e
MAX_ACTIVE="$(cat "$RELATED_TEST_COORD_ROOT/max-active" 2>/dev/null || true)"
HEAVY_ROOT_COUNT="$(awk '{print $2}' "$RELATED_TEST_COORD_ROOT/heavy-roots" | sort -u | wc -l | tr -d ' ')"
if [[ -z "${HEAVY_FAILURE:-}" && "$MAX_ACTIVE" -eq 1 && "$HEAVY_ROOT_COUNT" -eq 1 ]]; then
  pass "same-user sibling worktrees share one coordinator root and its one-run heavy cap"
else
  fail "heavy run cap" "max=${MAX_ACTIVE:-missing} failure=${HEAVY_FAILURE:-0} roots=$(tr '\n' ' ' < "$RELATED_TEST_COORD_ROOT/heavy-roots") logs=$(cat "$TMP/heavy-repo.log" "$TMP/heavy-repo-sibling-a.log" "$TMP/heavy-repo-sibling-b.log")"
fi

echo "=== changed tests are never deferred; their failure stays local ==="
for i in $(seq 1 41); do
  printf 'export const direct_%s = %s;\n' "$i" "$i" > "$FAKE_REPO/tests/direct-$i.test.ts"
done
cat > "$TMP/failing-executor.sh" <<'EOF'
#!/usr/bin/env bash
exit 1
EOF
chmod +x "$TMP/failing-executor.sh"
set +e
OUT="$(
  cd "$FAKE_REPO"
  WAVEMILL_RUN_RELATED_SCAN_ROOTS="$FAKE_REPO/shared:$FAKE_REPO/tools:$FAKE_REPO/tests" \
    RELATED_TEST_COORD_ROOT="$RELATED_TEST_COORD_ROOT" WAVEMILL_RUN_RELATED_EXECUTOR="$TMP/failing-executor.sh" \
    bash "$FAKE_REPO/tests/run-related.sh" tests/direct-*.test.ts 2>&1
)"
FOCUSED_FAILURE_RC=$?
set -e
if [[ "$FOCUSED_FAILURE_RC" -eq 1 ]] && grep -q '\[FAIL\] node --test' <<< "$OUT"; then
  pass "41 changed tests all run locally and their failure fails the run"
else
  fail "changed tests run locally" "exit=$FOCUSED_FAILURE_RC output=$OUT"
fi

echo "=== the selector's time budget bounds a shell-only change ==="
FAKE_REPO3="$TMP/repo3"
mkdir -p "$FAKE_REPO3/shared/lib" "$FAKE_REPO3/tools/related-tests" "$FAKE_REPO3/tests" "$FAKE_REPO3/tests/fakes"
cp "$REPO_ROOT/tools/related-tests/"*.ts "$FAKE_REPO3/tools/related-tests/"
cp "$REPO_ROOT/shared/lib/test-discovery.ts" "$FAKE_REPO3/shared/lib/"
cp "$REPO_ROOT/tests/run-related.sh" "$FAKE_REPO3/tests/"
cp "$REPO_ROOT/tests/fakes/run-limit.sh" "$FAKE_REPO3/tests/fakes/"
printf '#!/usr/bin/env bash\nfn_alpha_one() {\n  echo alpha\n}\n\nfn_beta_two() {\n  echo beta\n}\n' \
  > "$FAKE_REPO3/shared/lib/budget-lib.sh"
for i in 1 2 3 4; do
  printf '#!/usr/bin/env bash\nsource "$(dirname "$0")/../shared/lib/budget-lib.sh"\n' > "$FAKE_REPO3/tests/budget-dep-$i.test.sh"
done
printf '#!/usr/bin/env bash\necho changed\n' > "$FAKE_REPO3/tests/changed-heavy.test.sh"
# 4 x 40 s of basename references exceed the 120 s default budget; the
# changed test costs more than the whole budget and still runs.
printf '%s\n' '{"version":1,"defaultMs":1000,"suites":{"shell":{' \
  '"budget-dep-1.test.sh":40000,"budget-dep-2.test.sh":40000,' \
  '"budget-dep-3.test.sh":40000,"budget-dep-4.test.sh":40000,' \
  '"changed-heavy.test.sh":500000}}}' > "$FAKE_REPO3/tests/ci-test-weights.json"
git -C "$FAKE_REPO3" init -q
git -C "$FAKE_REPO3" add .
git -C "$FAKE_REPO3" -c user.name=test -c user.email=test@example.invalid commit -qm fixture
run_in_fake3() {
  ( cd "$FAKE_REPO3" && WAVEMILL_RUN_RELATED_SCAN_ROOTS="$FAKE_REPO3/shared:$FAKE_REPO3/tools:$FAKE_REPO3/tests" \
      bash "$FAKE_REPO3/tests/run-related.sh" "$@" 2>&1 )
}
OUT="$(run_in_fake3 --dry-run --base HEAD shared/lib/budget-lib.sh tests/changed-heavy.test.sh)"
LISTED="$(run_in_fake3 --list --base HEAD shared/lib/budget-lib.sh tests/changed-heavy.test.sh)"
BUDGET_DEPS="$(grep -c '^tests/budget-dep-' <<< "$LISTED" || true)"
if [[ "$BUDGET_DEPS" -eq 3 ]] \
  && grep -q '^\[run-related\] local budget 120s: .* deferred 1 entries to PR CI' <<< "$OUT" \
  && grep -q '\[changed-test\] tests/changed-heavy.test.sh' <<< "$OUT" \
  && grep -q '\[preflight\] __preflight__' <<< "$OUT"; then
  pass "budget keeps 3 of 4 basename references (120 s), defers one, keeps changed test and preflight"
else
  fail "time budget" "budget-deps=$BUDGET_DEPS output=$OUT"
fi

echo "=== shell-fn follows the functions the diff touches ==="
# Callers that reach the functions without naming the file.
printf '#!/usr/bin/env bash\nfn_alpha_one\n' > "$FAKE_REPO3/tests/uses-alpha.test.sh"
printf '#!/usr/bin/env bash\nfn_beta_two\n' > "$FAKE_REPO3/tests/uses-beta.test.sh"
printf '#!/usr/bin/env bash\nfn_alpha_one() {\n  echo alpha changed\n}\n\nfn_beta_two() {\n  echo beta\n}\n' \
  > "$FAKE_REPO3/shared/lib/budget-lib.sh"
OUT="$(run_in_fake3 --dry-run --base HEAD shared/lib/budget-lib.sh)"
if grep -q '\[shell-fn:fn_alpha_one\] tests/uses-alpha.test.sh' <<< "$OUT" && ! grep -q 'uses-beta' <<< "$OUT"; then
  pass "touching fn_alpha_one selects its caller, not callers of fn_beta_two"
else
  fail "diff-scoped shell-fn" "output=$OUT"
fi

echo "=== [FAIL] output truncates to first 20 lines ==="
# Create a shell test that fails with 100 lines of output, drive run-related
# with WAVEMILL_RUN_RELATED_FAKE_RUNNER unset so the real runner executes.
FAKE_REPO2="$TMP/repo2"
mkdir -p "$FAKE_REPO2/shared/lib" "$FAKE_REPO2/tools/related-tests" "$FAKE_REPO2/tests" "$FAKE_REPO2/tests/fakes"
git -C "$FAKE_REPO2" init -q
cp "$REPO_ROOT/tools/related-tests/"*.ts "$FAKE_REPO2/tools/related-tests/"
cp "$REPO_ROOT/shared/lib/test-discovery.ts" "$FAKE_REPO2/shared/lib/"
cp "$REPO_ROOT/tests/run-related.sh" "$FAKE_REPO2/tests/"
cp "$REPO_ROOT/tests/fakes/run-limit.sh" "$FAKE_REPO2/tests/fakes/"
cp "$REPO_ROOT/shared/lib/related-test-coordinator.sh" "$FAKE_REPO2/shared/lib/"
cp "$REPO_ROOT/shared/lib/state-lock.sh" "$FAKE_REPO2/shared/lib/"
cp "$REPO_ROOT/shared/lib/process-identity.sh" "$FAKE_REPO2/shared/lib/"
chmod +x "$FAKE_REPO2/tests/run-related.sh"
cat > "$FAKE_REPO2/shared/lib/subject.sh" <<'EOF'
#!/usr/bin/env bash
subject_sh_do_a_thing() { echo "subject_sh"; }
EOF
cat > "$FAKE_REPO2/tests/loud.test.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
# shellcheck source=/dev/null
source "$(dirname "$0")/../shared/lib/subject.sh"
for i in $(seq 1 100); do echo "LOUD-OUTPUT-LINE-$i"; done
exit 1
EOF
chmod +x "$FAKE_REPO2/tests/loud.test.sh"
OUT="$(
  cd "$FAKE_REPO2"
  WAVEMILL_RUN_RELATED_SCAN_ROOTS="$FAKE_REPO2/shared:$FAKE_REPO2/tests" \
    bash "$FAKE_REPO2/tests/run-related.sh" --time-limit-seconds 300 shared/lib/subject.sh 2>&1 || true
)"
# Count LOUD-OUTPUT-LINE occurrences in reported output; must be <= 20
COUNT=$(printf '%s\n' "$OUT" | grep -c 'LOUD-OUTPUT-LINE' || true)
if [[ "$COUNT" -gt 0 && "$COUNT" -le 20 ]] && printf '%s\n' "$OUT" | grep -q 'lines truncated'; then
  pass "[FAIL] truncates output to 20 lines + emits truncation marker"
else
  fail "truncation" "LOUD count=$COUNT, truncation marker missing. Output head:\n$(printf '%s\n' "$OUT" | head -25)"
fi

echo
echo "Results: PASS=$PASS FAIL=$FAIL"
[[ "$FAIL" -eq 0 ]]
