#!/usr/bin/env bash
# Golden replay for HOK-3526.  The focused shell test drives the actual
# control-pane supervisor seam and injects the recorded lock-release exit.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP monitor-supervisor-recovery journey: $reason"
  exit 0
fi

journey_init monitor-supervisor-recovery
journey_set_tick_budget 2
journey_assert "failed health lock release is restarted by the supervisor" \
  bash "$JOURNEY_INSTALL_DIR/tests/monitor-supervisor.test.sh"
journey_finish
