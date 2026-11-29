#!/usr/bin/env bash
# Self-test for tests/run-related.sh.
#
# Builds a mktemp fake repo with:
#   - a tiny TS graph (a.ts imports b.ts; tests/a.test.ts imports a.ts)
#   - a tiny shell dep tree (lib.sh sourced by tests/lib.test.sh)
#
# Then exercises --list, --dry-run, mill-core journey selection (smoke +
# changed journeys, --all-journeys, --no-journeys), execution coordination,
# and the [FAIL] truncation path. All writes go to the mktemp tree (no tracked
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
mkdir -p "$FAKE_REPO/shared/lib" "$FAKE_REPO/tools/related-tests" "$FAKE_REPO/tests"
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
cp "$REPO_ROOT/shared/lib/related-test-coordinator.sh" "$FAKE_REPO/shared/lib/"
cp "$REPO_ROOT/shared/lib/state-lock.sh" "$FAKE_REPO/shared/lib/"
cp "$REPO_ROOT/shared/lib/process-identity.sh" "$FAKE_REPO/shared/lib/"
chmod +x "$FAKE_REPO/tests/run-related.sh"

# Point module resolution at the real node_modules so the fake repo can resolve it.
export NODE_PATH="$REPO_ROOT/node_modules"
export RELATED_TEST_COORD_ROOT="$TMP/coord"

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

echo "=== [FAIL] output truncates to first 20 lines ==="
# Create a shell test that fails with 100 lines of output, drive run-related
# with WAVEMILL_RUN_RELATED_FAKE_RUNNER unset so the real runner executes.
FAKE_REPO2="$TMP/repo2"
mkdir -p "$FAKE_REPO2/shared/lib" "$FAKE_REPO2/tools/related-tests" "$FAKE_REPO2/tests"
git -C "$FAKE_REPO2" init -q
cp "$REPO_ROOT/tools/related-tests/"*.ts "$FAKE_REPO2/tools/related-tests/"
cp "$REPO_ROOT/shared/lib/test-discovery.ts" "$FAKE_REPO2/shared/lib/"
cp "$REPO_ROOT/tests/run-related.sh" "$FAKE_REPO2/tests/"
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
    bash "$FAKE_REPO2/tests/run-related.sh" shared/lib/subject.sh 2>&1 || true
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
