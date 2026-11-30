#!/usr/bin/env bash
# Golden journey: a related-test owner generation never lets a later follower
# inherit an earlier result after owner recovery (HOK-3525).
set -euo pipefail
source "$(dirname "$0")/harness.sh"

reason="$(journey_skip_reason)"
if [[ -n "$reason" ]]; then echo "SKIP related-test-coordination journey: $reason"; exit 0; fi

journey_init related-test-coordination
journey_set_tick_budget 1
export RELATED_TEST_COORD_ROOT="$JOURNEY_TMP/related-test-coordination"
# This uses the production lock/coordinator pair against a real temporary
# worktree created by the shared journey fakes.
source "$JOURNEY_INSTALL_DIR/shared/lib/related-test-coordinator.sh"
related_tests_init "$REPO_DIR"
related_tests_claim_worktree 1
related_tests_publish_status 0
related_tests_finish 0

# A new owner must discard that completed generation before it executes.
related_tests_init "$REPO_DIR"
related_tests_claim_worktree 1
journey_assert "new owner clears the previous result generation" test ! -e "$RELATED_OWNER_RESULT"
related_tests_finish 0
journey_finish
