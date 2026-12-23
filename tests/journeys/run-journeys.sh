#!/usr/bin/env bash
# Run golden journeys (HOK-3227, HOK-3689).
#
#   bash tests/journeys/run-journeys.sh                      # every journey
#   bash tests/journeys/run-journeys.sh happy-path           # one journey by name
#   bash tests/journeys/run-journeys.sh --list               # print journey ids (journeys/<name>.journey.sh)
#   bash tests/journeys/run-journeys.sh --shard 2/20         # run shard 2 of 20
#   bash tests/journeys/run-journeys.sh --timing-out FILE    # write timing JSON
#
# Suite membership is discovered from tests/journeys/*.journey.sh via
# shared/lib/test-discovery.ts (HOK-3689). Sharding uses the same weighted
# partitioner as shell/unit/custom suites.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_DIR="$(cd "$DIR/../.." && pwd)"

# Backstop reaper (HOK-3329): before any journey starts, tear down worlds whose
# owner or watcher died without completing cleanup. Every world this run
# creates is logged to FAKES_WORLD_LOG for the hygiene check at the end.
source "$INSTALL_DIR/tests/fakes/lib.sh"
fakes_reap_stale_worlds
RUN_TMP="$(mktemp -d "${TMPDIR:-/tmp}/run-journeys.XXXXXX")"

# Shard and timing state declared before the EXIT trap, so the trap handler can
# safely reference these under `set -u` even on an early exit (arg-parse error,
# --list, --shard validation failure).
SHARD_INDEX=1
SHARD_TOTAL=1
LIST_ONLY=0
TIMING_OUT=""
NAMED_JOURNEYS=()
TIMING_ENTRIES=()

write_timing_doc() {
  [[ -z "$TIMING_OUT" ]] && return 0
  local generated_at run_id sha tmp sep entry
  generated_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  run_id="${GITHUB_RUN_ID:-local}"
  sha="${GITHUB_SHA:-local}"
  tmp="${TIMING_OUT}.tmp.$$"
  {
    printf '{"suite":"journeys","shard":"%s/%s","runId":"%s","sha":"%s","generatedAt":"%s","tests":[' \
      "$SHARD_INDEX" "$SHARD_TOTAL" "$run_id" "$sha" "$generated_at"
    sep=""
    if (( ${#TIMING_ENTRIES[@]} > 0 )); then
      for entry in "${TIMING_ENTRIES[@]}"; do
        printf '%s%s' "$sep" "$entry"
        sep=","
      done
    fi
    printf ']}\n'
  } > "$tmp"
  mv "$tmp" "$TIMING_OUT"
  echo "timing written: $TIMING_OUT"
}

# Both cleanup and the timing writer must run on exit. Bash EXIT traps do not
# chain (a second `trap ... EXIT` replaces the first), so install one combined
# handler up front. write_timing_doc is a no-op until TIMING_OUT is set.
on_exit() {
  write_timing_doc
  rm -rf "$RUN_TMP"
}
trap on_exit EXIT
export FAKES_WORLD_LOG="$RUN_TMP/worlds.jsonl"
: > "$FAKES_WORLD_LOG"

# Discover all journeys via test-discovery.ts. IDs are journeys/<name>.journey.sh.
if ! DISCOVERED="$(cd "$INSTALL_DIR" && node tools/discover-tests.ts --suite journeys)"; then
  echo "run-journeys.sh: test discovery failed" >&2
  exit 2
fi
ALL_IDS=()
while IFS= read -r line; do
  [[ -n "$line" ]] && ALL_IDS+=("$line")
done <<< "$DISCOVERED"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --list)
      LIST_ONLY=1
      shift
      ;;
    --shard)
      if [[ ! "${2:-}" =~ ^[0-9]+/[0-9]+$ ]]; then
        echo "run-journeys.sh: --shard requires INDEX/TOTAL (e.g. 2/20)" >&2
        exit 2
      fi
      SHARD_INDEX="${2%%/*}"
      SHARD_TOTAL="${2##*/}"
      shift 2
      ;;
    --timing-out)
      if [[ -z "${2:-}" ]]; then
        echo "run-journeys.sh: --timing-out requires a file path" >&2
        exit 2
      fi
      TIMING_OUT="$2"
      shift 2
      ;;
    -*)
      echo "run-journeys.sh: unknown option '$1'" >&2
      exit 2
      ;;
    *)
      NAMED_JOURNEYS+=("$1")
      shift
      ;;
  esac
done

if (( LIST_ONLY == 1 )); then
  printf '%s\n' "${ALL_IDS[@]}"
  exit 0
fi

# Named-journey invocation (backward compat): run-journeys.sh <name> [<name>...]
if (( ${#NAMED_JOURNEYS[@]} > 0 )); then
  for name in "${NAMED_JOURNEYS[@]}"; do
    file="$DIR/$name.journey.sh"
    if [[ ! -f "$file" ]]; then
      echo "run-journeys.sh: unknown journey '$name'" >&2
      exit 2
    fi
    # Respect wavemill-test-suite opt-out markers (e.g. `none` for a known-
    # hanging journey): skip if not in discovery, so run-related.sh callers
    # automatically skip opted-out journeys without having to filter them.
    id="journeys/$name.journey.sh"
    if ! printf '%s\n' "${ALL_IDS[@]}" | grep -qxF "$id"; then
      echo "run-journeys.sh: skipping '$name' (opted out of journeys suite via wavemill-test-suite marker)" >&2
      continue
    fi
    echo ""
    echo ">>> journey: $name"
    bash "$file"
  done
  exit 0
fi

if (( SHARD_TOTAL < 1 || SHARD_INDEX < 1 || SHARD_INDEX > SHARD_TOTAL )); then
  echo "run-journeys.sh: invalid shard ${SHARD_INDEX}/${SHARD_TOTAL}" >&2
  exit 2
fi

# Select shard via weighted partitioner (same pattern as run-shell-suite.sh).
if (( SHARD_TOTAL == 1 )); then
  SELECTED=("${ALL_IDS[@]}")
else
  if ! SELECTION="$(
    printf '%s\n' "${ALL_IDS[@]}" |
      (cd "$INSTALL_DIR" && node tools/partition-tests.ts --suite journeys --shard "${SHARD_INDEX}/${SHARD_TOTAL}")
  )"; then
    echo "run-journeys.sh: partitioner failed for shard ${SHARD_INDEX}/${SHARD_TOTAL}" >&2
    exit 2
  fi
  SELECTED=()
  while IFS= read -r line; do
    [[ -n "$line" ]] && SELECTED+=("$line")
  done <<< "$SELECTION"
fi

if (( ${#SELECTED[@]} == 0 )); then
  echo "run-journeys.sh: shard ${SHARD_INDEX}/${SHARD_TOTAL} selected no journeys" >&2
  exit 2
fi

now_ms() {
  if command -v perl >/dev/null 2>&1; then
    perl -MTime::HiRes=time -e 'printf("%d", time()*1000)'
  elif command -v node >/dev/null 2>&1; then
    node -e 'process.stdout.write(String(Date.now()))'
  else
    # Second-granularity fallback keeps timing arithmetic safe under set -e
    # when neither perl nor node is on PATH; CI runners always have node.
    printf '%d' "$(( $(date +%s) * 1000 ))"
  fi
}

record_timing() {
  local id="$1" elapsed="$2" result="$3"
  TIMING_ENTRIES+=("{\"id\":\"${id}\",\"elapsedMs\":${elapsed},\"result\":\"${result}\"}")
}

if (( SHARD_TOTAL > 1 )); then
  echo "=== Journey suite shard ${SHARD_INDEX}/${SHARD_TOTAL} (${#SELECTED[@]} of ${#ALL_IDS[@]} journeys) ==="
else
  echo "=== Journey suite (${#ALL_IDS[@]} journeys) ==="
fi

failed=()
for id in "${SELECTED[@]}"; do
  # id is e.g. journeys/happy-path.journey.sh; strip to get the name.
  name="${id#journeys/}"
  name="${name%.journey.sh}"
  file="$DIR/$name.journey.sh"
  if [[ ! -f "$file" ]]; then
    echo "run-journeys.sh: missing journey file $file" >&2
    exit 1
  fi
  echo ""
  echo ">>> journey: $name"
  start="$(now_ms)"
  set +e
  bash "$file"
  rc=$?
  set -e
  end="$(now_ms)"
  elapsed=$((end - start))
  if (( rc == 0 )); then
    record_timing "$id" "$elapsed" "pass"
  else
    record_timing "$id" "$elapsed" "fail"
    failed+=("$name")
  fi
done

# Hygiene (HOK-3329): nothing from this run's own worlds may survive it — no
# record, registered process group, tmux socket or (unless JOURNEY_KEEP_TMP=1)
# world dir. Worlds of concurrent runs are not ours and are not inspected.
strays=()
while IFS=$'\t' read -r kind a b; do
  case "$kind" in
    world)
      [[ -e "$a" ]] && strays+=("record $a")
      [[ -e "$b" ]] && strays+=("socket $b")
      ;;
    dir)
      [[ "${JOURNEY_KEEP_TMP:-0}" != "1" && -e "$a" ]] && strays+=("dir $a")
      ;;
    pgid)
      kill -0 -- "-$a" 2>/dev/null && strays+=("pgid $a")
      ;;
  esac
done < <(jq -r --arg reg "$FAKES_WORLDS_DIR" '
  if .world then
    ["world", "\($reg)/\(.world.id).json", .world.tmuxSocket], ["dir", .world.worldDir, ""]
  else
    ["pgid", (.pgid | tostring), ""]
  end | @tsv' "$FAKES_WORLD_LOG")
if (( ${#strays[@]} > 0 )); then
  printf 'run-journeys: left behind after the run: %s\n' "${strays[@]}" >&2
  exit 1
fi

if (( ${#failed[@]} > 0 )); then
  echo "--- journeys failed: ${failed[*]} ---"
  exit 1
fi
echo "--- journeys passed (${#SELECTED[@]}) ---"
