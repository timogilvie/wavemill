#!/usr/bin/env bash
#
# Run only the tests related to the current change.
#
#   bash tests/run-related.sh [--base <ref>] [--list] [--dry-run] [--no-journeys|--all-journeys] [files...]
#
# Selection:
#   - TS: tests that import a changed module, transitively (regex scan +
#     reverse-dep index cached at .wavemill/cache/related-test-graph.json).
#   - Shell: tests that call a function the diff touches in a changed .sh
#     file, or reference the file by basename.
#   - Preflight guards: `npm run test:preflight` when any file under
#     tools/check-*.ts, tests/check-*.test.sh, tests/check-*.test.ts, or
#     shared/lib/*.sh is changed.
#   - Journeys: when any mill-core path is changed, the happy-path smoke
#     journey plus every changed tests/journeys/*.journey.sh, in one
#     run-journeys.sh call. The full journey matrix is the required "Golden
#     Journeys" CI check; --all-journeys runs it locally, --no-journeys skips
#     journeys entirely.
#   - Budget: the selector (tools/related-tests/select-core.ts) bounds the
#     plan by relatedTests.maxLocalCiSeconds of CI time and defers the rest to
#     PR CI; this script prints its deferral line and runs the plan as given.
#
# Change set defaults to:
#   git diff --name-only <base>...HEAD ∪ unstaged ∪ staged
# where <base> is the first available of:
#   origin/auto/integration, origin/main, main.
#
# Positional files override the diff.
#
# Target budget: under 60 s for a typical single-module change (no mill-core
# edit). The script prints [elapsed] at the end so agents and CI can verify.
#
# Env:
#   WAVEMILL_RUN_RELATED_SCAN_ROOTS  Colon-separated dirs for the TS graph
#                                    scan (test-only override).
#   WAVEMILL_RUN_RELATED_FAKE_RUNNER When set, the executor prints [FAKE] for
#                                    each selected test and exits 0 without
#                                    running anything. Used by the measurement
#                                    helper to time selection, not test
#                                    execution.
#
# Exit codes:
#   0 nothing selected OR all selected pass
#   1 at least one selected test failed
#   2 argument/usage error

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

print_usage() {
  cat <<'EOF'
Usage: bash tests/run-related.sh [--base <ref>] [--list] [--dry-run] [--no-journeys|--all-journeys] [files...]

Options:
  --base <ref>     Diff base (default: origin/auto/integration, falling back
                   to origin/main, then main).
  --list           Print selected tests, one per line, and exit 0.
  --dry-run        Print the full plan with reason tags and exit 0.
  --no-journeys    Suppress journey injection even if mill-core paths
                   changed.
  --all-journeys   On a mill-core change, run every golden journey instead of
                   the happy-path smoke journey plus changed journeys (slow:
                   ~2 min per journey locally; CI runs them all anyway).
  --help           Show this message.

Positional files...: override the diff. When given, exactly these files are
treated as the change set.

Risks and misses:
  - TS selection uses regex-only import resolution; dynamic imports via
    computed strings and tsconfig path-alias remaps may be missed. Any
    change to tsconfig*.json or package.json falls back to running the
    preflight guards (safe superset).
  - Shell selection is coarse (basename grep + whole-word scan for the
    functions the diff touches). Related tests beyond the local time budget
    (relatedTests.maxLocalCiSeconds) are deferred to PR CI.
EOF
}

BASE_REF=""
LIST_ONLY=0
DRY_RUN=0
NO_JOURNEYS=0
ALL_JOURNEYS=0
POSITIONAL_FILES=()
TIME_LIMIT_OVERRIDE=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --base)
      shift
      [[ $# -gt 0 ]] || { echo "run-related.sh: --base requires an argument" >&2; exit 2; }
      BASE_REF="$1"
      shift
      ;;
    --base=*)
      BASE_REF="${1#--base=}"
      shift
      ;;
    --list) LIST_ONLY=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --no-journeys) NO_JOURNEYS=1; shift ;;
    --all-journeys) ALL_JOURNEYS=1; shift ;;
    --time-limit-seconds)
      shift
      [[ $# -gt 0 && "$1" =~ ^[0-9]+$ ]] && (( $1 > 0 )) || \
        { echo "run-related.sh: --time-limit-seconds must be a positive integer" >&2; exit 2; }
      TIME_LIMIT_OVERRIDE="$1"
      shift
      ;;
    --help|-h) print_usage; exit 0 ;;
    --) shift; while [[ $# -gt 0 ]]; do POSITIONAL_FILES+=("$1"); shift; done ;;
    --*) echo "run-related.sh: unknown argument: $1" >&2; print_usage >&2; exit 2 ;;
    *) POSITIONAL_FILES+=("$1"); shift ;;
  esac
done

if [[ "$NO_JOURNEYS" -eq 1 && "$ALL_JOURNEYS" -eq 1 ]]; then
  echo "run-related.sh: --no-journeys and --all-journeys are mutually exclusive" >&2
  exit 2
fi

timestamp_start=$(date +%s)
RELATED_COMPLETED=0

# Per-test wall-clock limit (HOK-3770). world_run_with_limit is defined here;
# the limit value itself is read later (after --list/--dry-run early exits).
# shellcheck source=fakes/run-limit.sh
source "$SCRIPT_DIR/fakes/run-limit.sh"

resolve_base_ref() {
  if [[ -n "$BASE_REF" ]]; then
    if git -C "$REPO_ROOT" rev-parse --verify "$BASE_REF" >/dev/null 2>&1; then
      echo "$BASE_REF"
      return 0
    fi
    echo "run-related.sh: --base '$BASE_REF' does not resolve to a known ref" >&2
    return 1
  fi
  for cand in origin/auto/integration origin/main main; do
    if git -C "$REPO_ROOT" rev-parse --verify "$cand" >/dev/null 2>&1; then
      echo "$cand"
      return 0
    fi
  done
  return 1
}

compute_change_set() {
  if [[ ${#POSITIONAL_FILES[@]} -gt 0 ]]; then
    printf '%s\n' "${POSITIONAL_FILES[@]}" | sort -u
    return 0
  fi
  local base
  if ! base="$(resolve_base_ref)"; then
    # User explicitly asked for --base and it was invalid: resolve_base_ref
    # printed the error to stderr. A silent fallback would run on the wrong
    # change set, so bail out as a usage error.
    if [[ -n "$BASE_REF" ]]; then
      exit 2
    fi
    # Auto-fallback case: no candidate base available. Use just the local diff.
    {
      git -C "$REPO_ROOT" diff --name-only 2>/dev/null || true
      git -C "$REPO_ROOT" diff --name-only --cached 2>/dev/null || true
    } | sort -u
    return 0
  fi
  {
    git -C "$REPO_ROOT" diff --name-only "$base"...HEAD 2>/dev/null || true
    git -C "$REPO_ROOT" diff --name-only 2>/dev/null || true
    git -C "$REPO_ROOT" diff --name-only --cached 2>/dev/null || true
  } | sort -u
}

# `git diff -U0` of the change set (merge base to working tree), from which
# the selector takes the shell functions the change touches.
compute_change_diff() {
  local base from=HEAD
  if base="$(resolve_base_ref 2>/dev/null)"; then
    from="$(git -C "$REPO_ROOT" merge-base "$base" HEAD 2>/dev/null || echo "$base")"
  fi
  git -C "$REPO_ROOT" diff -U0 "$from" -- "${POSITIONAL_FILES[@]}" 2>/dev/null || true
}

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/wm-run-related.XXXXXX")"
cleanup_tmp() { rm -rf "$TMP_DIR"; }
trap cleanup_tmp EXIT

CHANGE_FILE="$TMP_DIR/changed.txt"
compute_change_set > "$CHANGE_FILE"
compute_change_diff > "$TMP_DIR/change.diff"

# Drop empty lines
awk 'NF' "$CHANGE_FILE" > "$CHANGE_FILE.tmp" && mv "$CHANGE_FILE.tmp" "$CHANGE_FILE"

if [[ ! -s "$CHANGE_FILE" ]]; then
  echo "[INFO] No changes vs base and no files provided; nothing to run."
  exit 0
fi

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[run-related] changed files:"
  while IFS= read -r line; do
    printf '  %s\n' "$line"
  done < "$CHANGE_FILE"
fi

PLAN_JSON="$TMP_DIR/plan.json"
SELECT_ARGS=()
if [[ "$NO_JOURNEYS" -eq 1 ]]; then SELECT_ARGS+=(--no-journeys); fi
if [[ "$ALL_JOURNEYS" -eq 1 ]]; then SELECT_ARGS+=(--all-journeys); fi
SELECT_ARGS+=(--repo-root "$REPO_ROOT" --files-from "$CHANGE_FILE" --diff-from "$TMP_DIR/change.diff")

if ! node "$REPO_ROOT/tools/related-tests/select.ts" "${SELECT_ARGS[@]}" > "$PLAN_JSON" 2> "$TMP_DIR/select.err"; then
  cat "$TMP_DIR/select.err" >&2
  exit 2
fi

# Parse plan with jq if present; otherwise with node (jq is nearly always
# installed on this repo's hosts, but keep a fallback). The node fallbacks
# default to CommonJS (no --input-type) so `require` is available.
mapfile -t SELECTED_LINES < <(
  if command -v jq >/dev/null 2>&1; then
    jq -r '.tests[] | "\(.path)\t\(.runner)\t\(.reason)"' "$PLAN_JSON"
  else
    node -e "const d=JSON.parse(require('fs').readFileSync('$PLAN_JSON','utf8'));for(const t of d.tests){console.log(t.path+'\t'+t.runner+'\t'+t.reason);}"
  fi
)

JOURNEYS_INJECTED="$(
  if command -v jq >/dev/null 2>&1; then
    jq -r '.journeysInjected' "$PLAN_JSON"
  else
    node -e "console.log(JSON.parse(require('fs').readFileSync('$PLAN_JSON','utf8')).journeysInjected)"
  fi
)"
DEFERRAL_NOTICE="$(
  if command -v jq >/dev/null 2>&1; then
    jq -r '.deferralNotice // empty' "$PLAN_JSON"
  else
    node -e "console.log(JSON.parse(require('fs').readFileSync('$PLAN_JSON','utf8')).deferralNotice ?? '')"
  fi
)"
# --list keeps stdout to paths only.
if [[ -n "$DEFERRAL_NOTICE" ]]; then
  if [[ "$LIST_ONLY" -eq 1 ]]; then echo "$DEFERRAL_NOTICE" >&2; else echo "$DEFERRAL_NOTICE"; fi
fi

if [[ ${#SELECTED_LINES[@]} -eq 0 ]]; then
  echo "[INFO] No tests selected for the current change."
  if [[ "$LIST_ONLY" -eq 1 || "$DRY_RUN" -eq 1 ]]; then
    exit 0
  fi
  exit 0
fi

if [[ "$LIST_ONLY" -eq 1 ]]; then
  for row in "${SELECTED_LINES[@]}"; do
    IFS=$'\t' read -r p _runner _reason <<< "$row"
    printf '%s\n' "$p"
  done
  exit 0
fi

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[run-related] plan (${#SELECTED_LINES[@]} entries):"
  for row in "${SELECTED_LINES[@]}"; do
    IFS=$'\t' read -r p runner reason <<< "$row"
    printf '  [%s] %-72s %s\n' "$reason" "$p" "$runner"
  done
  elapsed=$(( $(date +%s) - timestamp_start ))
  echo "[elapsed] ${elapsed}s (plan only)"
  exit 0
fi

# Execution limits are loaded through the canonical config reader when
# available; standalone fake repos use the documented defaults.
RELATED_HEAVY_TEST_THRESHOLD=10
RELATED_MAX_HEAVY=1
RELATED_LOCK_WAIT=1800
if [[ -f "$REPO_ROOT/shared/lib/config.ts" ]]; then
  read -r RELATED_HEAVY_TEST_THRESHOLD RELATED_MAX_HEAVY RELATED_LOCK_WAIT < <(
    cd "$REPO_ROOT" && npx tsx -e "import {getRelatedTestsConfig} from './shared/lib/config.ts'; const c=getRelatedTestsConfig(process.cwd()); console.log(c.heavyTestThreshold,c.maxHeavyRuns,c.lockWaitSeconds)"
  )
fi

source "$REPO_ROOT/shared/lib/related-test-coordinator.sh"
related_tests_init "$REPO_ROOT"
set +e
related_tests_claim_worktree "$RELATED_LOCK_WAIT"
CLAIM_STATUS=$?
set -e
if [[ "$CLAIM_STATUS" -eq 2 ]]; then exit "$RELATED_FOLLOWER_STATUS"; elif [[ "$CLAIM_STATUS" -ne 0 ]]; then exit 1; fi
HAS_JOURNEYS=0
for row in "${SELECTED_LINES[@]}"; do [[ "$(cut -f2 <<< "$row")" == journeys ]] && HAS_JOURNEYS=1; done
if [[ "$HAS_JOURNEYS" -eq 1 || ${#SELECTED_LINES[@]} -ge RELATED_HEAVY_TEST_THRESHOLD ]]; then
  if ! related_tests_acquire_heavy_slot "$RELATED_MAX_HEAVY" "$RELATED_LOCK_WAIT"; then related_tests_finish 1; exit 1; fi
fi
cleanup_related_tests() {
  local status="$1"
  related_tests_finish "$status"
  cleanup_tmp
}
on_related_test_interrupt() {
  local status="$1"
  trap - EXIT
  cleanup_related_tests "$status"
  exit "$status"
}
trap 'status=$?; cleanup_related_tests "$status"' EXIT
trap 'on_related_test_interrupt 130' INT
trap 'on_related_test_interrupt 143' TERM

# Group entries by runner.
NODE_TEST_FILES=()
TSX_TEST_FILES=()
BASH_TEST_FILES=()
RUN_PREFLIGHT=0
JOURNEY_NAMES=()

for row in "${SELECTED_LINES[@]}"; do
  IFS=$'\t' read -r p runner _reason <<< "$row"
  case "$runner" in
    node-test) NODE_TEST_FILES+=("$p") ;;
    tsx-single) TSX_TEST_FILES+=("$p") ;;
    bash-test) BASH_TEST_FILES+=("$p") ;;
    preflight) RUN_PREFLIGHT=1 ;;
    journeys) JOURNEY_NAMES+=("$(basename "$p" .journey.sh)") ;;
    *) echo "[WARN] unknown runner: $runner" >&2 ;;
  esac
done

FAILED_FILES=()
run_label() {
  echo "[run] $*"
}

report_failure() {
  local label="$1"
  local output_file="$2"
    echo "[FAIL] $label"
  if [[ -s "$output_file" ]]; then
    local total
    total=$(wc -l < "$output_file" | tr -d ' ')
    head -n 20 "$output_file" | sed 's/^/  /'
    if [[ "$total" -gt 20 ]]; then
      local rest=$((total - 20))
      echo "  [...$rest lines truncated]"
    fi
  else
    echo "  (no output captured)"
  fi
}

run_one() {
  local label="$1"; shift
  # Truncate the slug to 180 chars to stay under the 255-char filename limit
  # when many journeys are listed in the label (e.g. 46 journey names).
  local _slug; _slug="$(printf '%s' "$label" | tr '/.: ()' '______')"
  local output="$TMP_DIR/out.${_slug:0:180}.log"
  run_label "$label"
  if [[ -n "${WAVEMILL_RUN_RELATED_EXECUTOR:-}" ]]; then
    if "$WAVEMILL_RUN_RELATED_EXECUTOR" "$label" > "$output" 2>&1; then echo "[OK] $label"; return 0; fi
    FAILED_FILES+=("$label"$'\t'"$output")
    return 0
  fi
  if [[ -n "${WAVEMILL_RUN_RELATED_FAKE_RUNNER:-}" ]]; then
    echo "[FAKE] $label"
    echo "[OK] $label"
    return 0
  fi
  if ( cd "$REPO_ROOT" && "$@" ) > "$output" 2>&1; then
    echo "[OK] $label"
    return 0
  else
    FAILED_FILES+=("$label"$'\t'"$output")
    return 0
  fi
}

# Per-test wall-clock limit: read now that --list and --dry-run have already
# returned. Skip discovery for fake/custom-executor runs (world_run_with_limit
# is never reached in those paths). Use the same default the production path
# would end up with (5 minutes) rather than a tiny value: if a future change
# ever does reach world_run_with_limit under a fake runner, tests get a sane
# budget instead of being killed after 1 second with a cryptic FAIL line.
if [[ -n "${WAVEMILL_RUN_RELATED_FAKE_RUNNER:-}" || -n "${WAVEMILL_RUN_RELATED_EXECUTOR:-}" ]]; then
  PER_TEST_TIMEOUT_SECONDS=300
elif [[ -n "$TIME_LIMIT_OVERRIDE" ]]; then
  PER_TEST_TIMEOUT_SECONDS="$TIME_LIMIT_OVERRIDE"
else
  if ! PER_TEST_TIMEOUT_SECONDS="$(cd "$REPO_ROOT" && node tools/discover-tests.ts --time-limit-seconds 2>/dev/null)"; then
    echo "run-related.sh: [test-time-limit] could not read limit" >&2
    exit 2
  fi
fi
if [[ ! "$PER_TEST_TIMEOUT_SECONDS" =~ ^[0-9]+$ ]] || (( PER_TEST_TIMEOUT_SECONDS < 1 )); then
  echo "run-related.sh: [test-time-limit] could not read limit" >&2
  exit 2
fi

# Preflight runs first (fast, catches structural errors early).
if [[ "$RUN_PREFLIGHT" -eq 1 ]]; then
  run_one "preflight (npm run test:preflight)" npm run test:preflight
fi

# Unit tests: one node --test invocation per file under the shared watchdog
# (HOK-3770). `node --test-timeout` cannot interrupt a synchronous busy loop,
# which was the 2026-12-22 incident's case; the shared process-group watchdog
# does.
for uf in "${NODE_TEST_FILES[@]}"; do
  run_one "node --test $uf" world_run_with_limit "$PER_TEST_TIMEOUT_SECONDS" "$uf" -- node --test "$uf"
done

# Custom-harness TS tests under tsx, each under the shared watchdog.
for tf in "${TSX_TEST_FILES[@]}"; do
  run_one "tsx $tf" world_run_with_limit "$PER_TEST_TIMEOUT_SECONDS" "$tf" -- npx tsx "$tf"
done

# Bash tests, each under the shared watchdog.
for sf in "${BASH_TEST_FILES[@]}"; do
  run_one "bash $sf" world_run_with_limit "$PER_TEST_TIMEOUT_SECONDS" "$sf" -- bash "$sf"
done

# Journeys last (longest), in one run-journeys.sh call so its stale-world
# reaper and hygiene check run once.
if [[ ${#JOURNEY_NAMES[@]} -gt 0 ]]; then
  if [[ "$ALL_JOURNEYS" -eq 1 ]]; then
    echo "[mill-core] running all ${#JOURNEY_NAMES[@]} journeys" >&2
  else
    echo "[mill-core] running ${#JOURNEY_NAMES[@]} journey(s): ${JOURNEY_NAMES[*]} — CI's Golden Journeys check runs the full matrix (--all-journeys to run it here)" >&2
  fi
  run_one "journeys (${JOURNEY_NAMES[*]})" bash tests/journeys/run-journeys.sh "${JOURNEY_NAMES[@]}"
fi

elapsed=$(( $(date +%s) - timestamp_start ))

if [[ ${#FAILED_FILES[@]} -eq 0 ]]; then
  echo "[OK] all ${#SELECTED_LINES[@]} local tests passed"
  echo "[elapsed] ${elapsed}s"
  related_tests_publish_status 0
  exit 0
fi

echo
echo "[run-related] ${#FAILED_FILES[@]} failing:"
for row in "${FAILED_FILES[@]}"; do
  IFS=$'\t' read -r label output_file <<< "$row"
  report_failure "$label" "$output_file"
done
echo "[elapsed] ${elapsed}s"
related_tests_publish_status 1
exit 1
