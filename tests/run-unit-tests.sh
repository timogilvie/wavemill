#!/usr/bin/env bash
set -euo pipefail

# Runner for the node:test unit suite (previously a ~190-file list inlined in
# package.json). Supports sharding so CI can spread it across parallel jobs.
#
# Usage:
#   bash tests/run-unit-tests.sh                    # run every test
#   bash tests/run-unit-tests.sh --shard 2/7        # run shard 2 of 7
#   bash tests/run-unit-tests.sh --list             # print selected tests and exit
#   bash tests/run-unit-tests.sh --timing-out FILE  # also write per-file timing JSON
#
# Shards are assigned by the deterministic weighted partitioner
# (tools/partition-tests.ts + tests/ci-test-weights.json): cost is heavily
# skewed toward a few subprocess-spawning files, so weighted assignment keeps
# shard runtimes balanced where round-robin could not. --shard 1/1 (the
# default) short-circuits to the full list without invoking the partitioner.
#
# Each shard hands its whole subset to a single 'node --test' invocation, which
# parallelizes across cores internally; sharding adds a second level on top by
# giving each shard its own runner.
#
# Timing output (--timing-out or TIMING_OUTPUT env) is a single bounded JSON
# document produced by tests/lib/unit-timing-reporter.mjs: one entry per test
# file with id, elapsed ms, and result. It contains only test ids, durations,
# and results -- never environment content.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

# Suite membership is discovered, never listed (HOK-3466): see
# shared/lib/test-discovery.ts for the pattern and marker rules. A discovery
# failure must fail the run loudly rather than run a partial suite.
if ! DISCOVERED="$(cd "$REPO_DIR" && node tools/discover-tests.ts --suite unit)"; then
  echo "run-unit-tests.sh: test discovery failed" >&2
  exit 2
fi
TESTS=()
while IFS= read -r line; do
  [[ -n "$line" ]] && TESTS+=("$line")
done <<< "$DISCOVERED"

SHARD_INDEX=1
SHARD_TOTAL=1
LIST_ONLY=0
TIMING_OUT="${TIMING_OUTPUT:-}"
TIME_LIMIT_OVERRIDE=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --shard)
      if [[ ! "${2:-}" =~ ^[0-9]+/[0-9]+$ ]]; then
        echo "run-unit-tests.sh: --shard requires INDEX/TOTAL (e.g. 2/5)" >&2
        exit 2
      fi
      SHARD_INDEX="${2%%/*}"
      SHARD_TOTAL="${2##*/}"
      shift 2
      ;;
    --list)
      LIST_ONLY=1
      shift
      ;;
    --timing-out)
      if [[ -z "${2:-}" ]]; then
        echo "run-unit-tests.sh: --timing-out requires a file path" >&2
        exit 2
      fi
      TIMING_OUT="$2"
      shift 2
      ;;
    --time-limit-seconds)
      if [[ ! "${2:-}" =~ ^[0-9]+$ ]] || (( ${2:-0} < 1 )); then
        echo "run-unit-tests.sh: --time-limit-seconds must be a positive integer" >&2
        exit 2
      fi
      TIME_LIMIT_OVERRIDE="$2"
      shift 2
      ;;
    *)
      echo "run-unit-tests.sh: unknown argument '$1'" >&2
      exit 2
      ;;
  esac
done

if (( SHARD_TOTAL < 1 || SHARD_INDEX < 1 || SHARD_INDEX > SHARD_TOTAL )); then
  echo "run-unit-tests.sh: invalid shard ${SHARD_INDEX}/${SHARD_TOTAL}" >&2
  exit 2
fi

if (( SHARD_TOTAL == 1 )); then
  SELECTED=("${TESTS[@]}")
else
  # Deterministic weighted partitioning. A partitioner failure must fail the
  # shard loudly: a silent fallback could drop or duplicate tests across the
  # matrix if one leg fell back while others did not.
  if ! SELECTION="$(
    printf '%s\n' "${TESTS[@]}" |
      node "$REPO_DIR/tools/partition-tests.ts" --suite unit --shard "${SHARD_INDEX}/${SHARD_TOTAL}"
  )"; then
    echo "run-unit-tests.sh: partitioner failed for shard ${SHARD_INDEX}/${SHARD_TOTAL}" >&2
    exit 2
  fi
  SELECTED=()
  while IFS= read -r line; do
    [[ -n "$line" ]] && SELECTED+=("$line")
  done <<< "$SELECTION"
fi

# A shard with no work is a configuration error, not a silent pass.
if (( ${#SELECTED[@]} == 0 )); then
  echo "run-unit-tests.sh: shard ${SHARD_INDEX}/${SHARD_TOTAL} selected no tests" >&2
  exit 2
fi

if (( LIST_ONLY == 1 )); then
  printf '%s\n' "${SELECTED[@]}"
  exit 0
fi

# This check is a real safety net: node --test only exits non-zero on a
# missing path when it is the sole argument -- alongside other existing paths
# it silently ignores the missing one (verified on Node 22).
missing=0
for f in "${SELECTED[@]}"; do
  if [[ ! -f "$REPO_DIR/$f" ]]; then
    echo "run-unit-tests.sh: missing test file $f" >&2
    missing=1
  fi
done
if (( missing == 1 )); then
  exit 1
fi

if (( SHARD_TOTAL > 1 )); then
  echo "=== Unit tests shard ${SHARD_INDEX}/${SHARD_TOTAL} (${#SELECTED[@]} of ${#TESTS[@]} files) ==="
else
  echo "=== Unit tests (${#TESTS[@]} files) ==="
fi

cd "$REPO_DIR"

# Per-test wall-clock limit (HOK-3770). One `node --test <file>` per file
# under the shared process-group watchdog: `node --test-timeout` cannot
# interrupt a synchronous busy loop, which was the 2026-12-22 incident's case
# (tend-scratch-prep.test.ts at 97% CPU for 19.7 h). The watchdog is what
# actually bounds a hung test by sending TERM/KILL to its process group.
# shellcheck source=fakes/run-limit.sh
source "$SCRIPT_DIR/fakes/run-limit.sh"
if [[ -n "$TIME_LIMIT_OVERRIDE" ]]; then
  UNIT_TEST_TIMEOUT="$TIME_LIMIT_OVERRIDE"
else
  if ! UNIT_TEST_TIMEOUT="$(node "$REPO_DIR/tools/discover-tests.ts" --time-limit-seconds 2>/dev/null)"; then
    echo "run-unit-tests.sh: [test-time-limit] could not read limit" >&2
    exit 2
  fi
fi
if [[ ! "$UNIT_TEST_TIMEOUT" =~ ^[0-9]+$ ]] || (( UNIT_TEST_TIMEOUT < 1 )); then
  echo "run-unit-tests.sh: [test-time-limit] could not read limit" >&2
  exit 2
fi

# HOK-3157: snapshot the tracked-file state before running tests.
# shellcheck source=lib/tracked-tree-guard.sh
source "$SCRIPT_DIR/lib/tracked-tree-guard.sh"
TREE_BEFORE="$(tracked_tree_snapshot "$REPO_DIR")"

# One `node --test <file>` per file so the shared watchdog can send SIGKILL
# to the exact test's process group. Serial within this shard: node --test's
# cross-file internal parallelism is replaced by cross-shard parallelism
# (CI already runs 7 shards). A shard-wide watchdog cannot name the failing
# test, which REQ-F3 requires.
export WAVEMILL_TIMING_SHARD="${SHARD_INDEX}/${SHARD_TOTAL}"

TMP_UNIT="$(mktemp -d "${TMPDIR:-/tmp}/wm-run-unit.XXXXXX")"
# shellcheck disable=SC2064
trap "rm -rf '$TMP_UNIT'" EXIT

status=0
TIMED_OUT=()
file_index=0
set +e
for f in "${SELECTED[@]}"; do
  if [[ -n "$TIMING_OUT" ]]; then
    world_run_with_limit "$UNIT_TEST_TIMEOUT" "$f" -- \
      node --test "--test-timeout=$(( UNIT_TEST_TIMEOUT * 1000 ))" \
        --test-reporter spec --test-reporter-destination stdout \
        --test-reporter "$REPO_DIR/tests/lib/unit-timing-reporter.mjs" \
        --test-reporter-destination "$TMP_UNIT/timing.$file_index.json" \
        "$f"
  else
    world_run_with_limit "$UNIT_TEST_TIMEOUT" "$f" -- \
      node --test "--test-timeout=$(( UNIT_TEST_TIMEOUT * 1000 ))" "$f"
  fi
  rc=$?
  if (( rc == 124 )); then
    TIMED_OUT+=("$f")
    if (( status == 0 )); then status=124; fi
  elif (( rc != 0 )); then
    if (( status == 0 )); then status="$rc"; fi
  fi
  file_index=$(( file_index + 1 ))
done
set -e

# Aggregate per-file timing JSONs into one bounded document. Each per-file
# JSON is {suite,tests:[{id,elapsedMs,result}...]}; we splice the entries.
if [[ -n "$TIMING_OUT" ]]; then
  _tmp="${TIMING_OUT}.tmp.$$"
  {
    printf '{"suite":"unit","shard":"%s/%s","runId":"%s","sha":"%s","generatedAt":"%s","tests":[' \
      "$SHARD_INDEX" "$SHARD_TOTAL" "${GITHUB_RUN_ID:-local}" "${GITHUB_SHA:-local}" \
      "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    _sep=""
    for ((i = 0; i < file_index; i++)); do
      [[ -s "$TMP_UNIT/timing.$i.json" ]] || continue
      _entries="$(node -e "const d=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));const t=d.tests||[];process.stdout.write(t.length?JSON.stringify(t).slice(1,-1):'')" "$TMP_UNIT/timing.$i.json" 2>/dev/null || true)"
      [[ -n "$_entries" ]] && { printf '%s%s' "$_sep" "$_entries"; _sep=","; }
    done
    printf ']}\n'
  } > "$_tmp" && mv "$_tmp" "$TIMING_OUT"
  unset _tmp _sep _entries
fi

if (( ${#TIMED_OUT[@]} > 0 )); then
  echo ""
  echo "--- Unit tests shard ${SHARD_INDEX}/${SHARD_TOTAL}: ${#TIMED_OUT[@]} tests timed out ---" >&2
  for t in "${TIMED_OUT[@]}"; do printf '  %s\n' "$t" >&2; done
fi

if ! tracked_tree_check "$REPO_DIR" "$TREE_BEFORE" run-unit-tests.sh; then
  if (( status == 0 )); then
    status=1
  fi
fi

exit "$status"
