#!/usr/bin/env bash
# Golden journey: the mill knows when it runs old code (HOK-3749).
#
# Protects against the 2026-12-18 incident: the mill started from its own
# checkout 14 commits behind origin/auto/integration, logged a warn that
# called the gap harmless, and ran old review code on tasks cut from newer
# code. Nothing recorded the mill's code SHA; nothing told the operator.
#
# The fake world's checkout stands in for the wavemill install
# (WAVEMILL_INSTALL_DIR / WAVEMILL_DIR point at it), so the install is the
# milled repo, as when wavemill mills itself. Each step drives the real
# startup primitives (wavemill_base_ref_preflight, wavemill_record_mill_code_sha)
# and the real invariant job (tools/state-invariants.ts → I11), and reads the
# urgent finding from observer-findings.jsonl, the path findings reach the
# operator by.
#
# Oracles:
#   1. start behind, clean checkout → fast-forwarded before the monitor would
#      be copied; millCodeSha is the origin tip; no I11 finding;
#   2. a mill-path merge mid-run → exactly one I11 finding (stable signature
#      across ticks, "restart the mill" recommendation);
#   3. restart → the new run's millCodeSha catches up; no new finding and the
#      signature is cleared;
#   4. start behind with a local edit git would overwrite → the mill starts,
#      the checkout is untouched, and one I11 finding names the new run;
#   5. no operator command is ever issued; the only touch is the restart.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP mill-code-currency journey: $reason"
  exit 0
fi

journey_init mill-code-currency
# No monitor runs here: the invariant job is driven directly.
journey_set_tick_budget 1
: > "$JOURNEY_TMP/logs/monitor.out"
journey_write_config '{"observer": {"enabled": true}}'
BASE="$JOURNEY_INTEGRATION_BRANCH"
git -C "$REPO_DIR" checkout -q "$BASE"
git -C "$REPO_DIR" merge -q --ff-only "origin/$BASE"
[[ -f "$STATE_FILE" ]] || printf '{"tasks":{}}\n' > "$STATE_FILE"
FINDINGS="$STATE_DIR/observer-findings.jsonl"
CACHE="$STATE_DIR/state-invariants-cache.json"

# One mill start: the run record gets its epoch, the base preflight runs (and
# may fast-forward the install checkout), then the code SHA is recorded.
start_run() {
  local epoch="$1"
  (
    # shellcheck source=/dev/null
    source "$JOURNEY_INSTALL_DIR/shared/lib/wavemill-common.sh"
    WAVEMILL_INSTALL_DIR="$REPO_DIR"
    state_mutate "$STATE_FILE" '.runEpoch = $e' --arg e "$epoch" >/dev/null
    wavemill_base_ref_preflight "$BASE" --force-fetch --json-out "$JOURNEY_TMP/preflight-$epoch.json"
    journey_log "$(wavemill_base_ref_report "$(cat "$JOURNEY_TMP/preflight-$epoch.json")")"
    wavemill_record_mill_code_sha "$STATE_FILE"
  ) >> "$JOURNEY_TMP/logs/startup.log" 2>&1 || journey_fail "mill start $epoch failed"
}

invariant_tick() {
  (cd "$JOURNEY_INSTALL_DIR" \
    && WAVEMILL_DIR="$REPO_DIR" node --import tsx tools/state-invariants.ts --repo-dir "$REPO_DIR") \
    >> "$JOURNEY_TMP/logs/state-invariants.log" 2>&1
}

i11_findings() {
  [[ -s "$FINDINGS" ]] || { echo 0; return; }
  jq -s '[.[] | select(.context.invariantId == "I11-mill-code-behind-base")] | length' "$FINDINGS"
}
i11_signatures() {
  [[ -s "$FINDINGS" ]] || return 0
  jq -r 'select(.context.invariantId == "I11-mill-code-behind-base") | .context.signature' "$FINDINGS"
}
origin_tip() { git -C "$REPO_DIR" rev-parse "refs/remotes/origin/$BASE"; }
mill_code_sha() { jq -r '.millCodeSha // empty' "$STATE_FILE"; }

# ── 1. start behind, clean → fast-forward ──────────────────────────────────
fakes_repo_commit "$BASE" shared/lib/journey-mill-change.sh 'echo v2' "mill change before start"
BEHIND_SHA="$(git -C "$REPO_DIR" rev-parse HEAD)"
start_run run-1
STEP1_HEAD="$(git -C "$REPO_DIR" rev-parse HEAD)"
STEP1_ORIGIN="$(origin_tip)"
STEP1_MILL_SHA="$(mill_code_sha)"
STEP1_FF="$(jq -r '.localFastForwarded' "$JOURNEY_TMP/preflight-run-1.json")"
invariant_tick
STEP1_FINDINGS="$(i11_findings)"

# ── 2. a mill-path merge mid-run → one restart item ────────────────────────
fakes_repo_commit "$BASE" tools/journey-new-tool.ts 'export {};' "mill tool merged mid-run"
git -C "$REPO_DIR" fetch -q origin
STEP2_ORIGIN="$(origin_tip)"
invariant_tick
invariant_tick
STEP2_FINDINGS="$(i11_findings)"
STEP2_SIGNATURE="$(i11_signatures | tail -1)"
STEP2_RECOMMENDATION="$(jq -rs '[.[] | select(.context.invariantId == "I11-mill-code-behind-base")][0].recommendation // empty' "$FINDINGS")"
STEP2_TIMES_SEEN="$(jq -r --arg s "run-1:$STEP2_ORIGIN" '.signatures["I11:" + $s].timesSeen // 0' "$CACHE")"

# ── 3. restart → caught up, item clears ────────────────────────────────────
start_run run-2
STEP3_MILL_SHA="$(mill_code_sha)"
invariant_tick
STEP3_FINDINGS="$(i11_findings)"
STEP3_CACHED="$(jq -r '[.signatures | keys[] | select(startswith("I11:"))] | length' "$CACHE")"

# ── 4. start behind with a local edit in the way → start, one item ─────────
fakes_repo_commit "$BASE" shared/lib/journey-dirty.sh 'echo upstream' "mill change the operator also touched"
printf 'echo operator-local\n' > "$REPO_DIR/shared/lib/journey-dirty.sh"
STEP4_PRE_HEAD="$(git -C "$REPO_DIR" rev-parse HEAD)"
start_run run-3
STEP4_HEAD="$(git -C "$REPO_DIR" rev-parse HEAD)"
STEP4_MILL_SHA="$(mill_code_sha)"
STEP4_ORIGIN="$(origin_tip)"
invariant_tick
STEP4_FINDINGS="$(i11_findings)"
STEP4_SIGNATURE="$(i11_signatures | tail -1)"

echo ""
echo "assertions:"
journey_assert "start behind: the install began behind origin" test "$BEHIND_SHA" != "$STEP1_ORIGIN"
journey_assert "start behind: the clean checkout was fast-forwarded" test "$STEP1_FF" = "true" -a "$STEP1_HEAD" = "$STEP1_ORIGIN"
journey_assert "start behind: millCodeSha is the fast-forwarded tip" test "$STEP1_MILL_SHA" = "$STEP1_ORIGIN"
journey_assert "start behind: no I11 finding after the fast-forward" test "$STEP1_FINDINGS" = "0"
journey_assert "mid-run merge: exactly one I11 finding over two ticks" test "$STEP2_FINDINGS" = "1"
journey_assert "mid-run merge: signature keyed on (runEpoch, origin SHA)" test "$STEP2_SIGNATURE" = "I11:run-1:$STEP2_ORIGIN"
journey_assert "mid-run merge: the second tick saw the same signature" test "$STEP2_TIMES_SEEN" = "2"
journey_assert "mid-run merge: the finding says to restart the mill" \
  grep -q "^restart the mill: 1 commits touching mill code since start$" <<<"$STEP2_RECOMMENDATION"
journey_assert "restart: millCodeSha caught up with origin" test "$STEP3_MILL_SHA" = "$STEP2_ORIGIN"
journey_assert "restart: no new I11 finding" test "$STEP3_FINDINGS" = "1"
journey_assert "restart: the I11 signature cleared" test "$STEP3_CACHED" = "0"
journey_assert "dirty start: the checkout was left alone" test "$STEP4_HEAD" = "$STEP4_PRE_HEAD"
journey_assert "dirty start: the operator's local edit survives" \
  grep -q "operator-local" "$REPO_DIR/shared/lib/journey-dirty.sh"
journey_assert "dirty start: millCodeSha is the pre-origin SHA" test "$STEP4_MILL_SHA" = "$STEP4_PRE_HEAD"
journey_assert "dirty start: one new I11 finding names the new run" \
  test "$STEP4_FINDINGS" = "2" -a "$STEP4_SIGNATURE" = "I11:run-3:$STEP4_ORIGIN"
journey_assert "no operator command was issued" test ! -s "$STATE_DIR/.operator-events.jsonl"

journey_finish
