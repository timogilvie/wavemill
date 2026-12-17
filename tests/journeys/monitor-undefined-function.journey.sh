#!/usr/bin/env bash
# Golden journey: the monitor calls a helper whose definition is gone.
#
# Protects against: a dropped `source` line or deleted function that nothing
# notices because the call site discards the failure (`helper || true`). The
# real monitor loop runs against a library bundle with one helper removed, and
# the gate every journey ends on (journey_finish) must fail and name it
# (HOK-3696).
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP monitor-undefined-function journey: $reason"
  exit 0
fi

ISSUE="JRN-1"
# Called on every pass as `linear_state_converge_tick || true`.
HELPER=linear_state_converge_tick
HELPER_LIB=wavemill-common.sh

journey_init monitor-undefined-function
fakes_linear_add_issue "$ISSUE" "Add journey output file" Todo

# The install's own libraries, except the one that loses the helper.
bundle="$JOURNEY_TMP/bundle"
mkdir -p "$bundle/shared/lib"
ln -s "$JOURNEY_INSTALL_DIR/tools" "$bundle/tools"
ln -s "$JOURNEY_INSTALL_DIR/shared/hooks" "$bundle/shared/hooks"
ln -s "$JOURNEY_INSTALL_DIR"/shared/lib/* "$bundle/shared/lib/"
rm "$bundle/shared/lib/$HELPER_LIB"
{ cat "$JOURNEY_INSTALL_DIR/shared/lib/$HELPER_LIB"; printf '\nunset -f %s\n' "$HELPER"; } \
  > "$bundle/shared/lib/$HELPER_LIB"
printf '%s=%q\n' LIB_DIR "$bundle/shared/lib" WAVEMILL_LIB_DIR "$bundle/shared/lib" >> "$MONITOR_ENV"

journey_start_monitor
journey_set_tick_budget 10
helper_recorded() { grep -q "^$HELPER"$'\t' "$FAKE_ROOT/logs/undefined-commands.log"; }
journey_wait_until "$ISSUE" 3 "the monitor called the removed helper" helper_recorded
# The loop survives the call: without the handler nothing would be visible.
journey_wait_until "$ISSUE" 5 "backlog offers $ISSUE" journey_backlog_offers "$ISSUE"

echo ""
echo "assertions:"
gate_rc=0
gate="$(unset JOURNEY_ARTIFACT_DIR; journey_finish 2>&1)" || gate_rc=$?
journey_assert "journey_finish fails" test "$gate_rc" = 1
journey_assert "the undefined call is its only failure" grep -q ': 1 failure(s) in ' <<< "$gate"
journey_assert "the failure names the helper and its call site" \
  grep -qE "^$HELPER"$'\t'".*/wavemill-monitor\.sh:[0-9]+$" <<< "$gate"
# Not journey_finish: this world must fail that gate.
if (( JOURNEY_FAILURES > 0 )); then
  printf '%s\n' "$gate"
  exit 1
fi
echo "--- journey $JOURNEY_NAME: passed in $(journey_elapsed)s / $(journey_tick) ticks ---"
