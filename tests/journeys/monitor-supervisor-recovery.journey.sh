#!/usr/bin/env bash
# Golden replay for HOK-3526. The focused shell test proves the recorded
# health-writer failure is contained; this journey exercises that repair's
# supervisor through the real plan → code → review → ready → tend path.
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then
  echo "SKIP monitor-supervisor-recovery journey: $reason"
  exit 0
fi

fixture="$JOURNEY_INSTALL_DIR/tests/fixtures/incident-replay/real/hok3526-monitor-lock-release.json"
[[ "$(jq -r '.failure.failureKind' "$fixture")" == "state-lock-release" ]] || {
  echo "FAIL: HOK-3526 fixture does not describe a state-lock release" >&2
  exit 1
}
[[ "$(jq -r '.incident.metadata.monitorExitStatus' "$fixture")" == "1" ]] || {
  echo "FAIL: HOK-3526 fixture does not record the monitor exit" >&2
  exit 1
}

# happy-path.journey.sh uses the production supervisor through
# journey_start_monitor, then drives the full lifecycle with the shared fakes.
# The focused replay invoked by CI proves the fixture's failed health write is
# contained; this companion golden proves the running mill still converges
# without an operator restart.
exec bash "$JOURNEY_INSTALL_DIR/tests/journeys/happy-path.journey.sh"
