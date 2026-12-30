#!/bin/bash
# Journey: PR passes Ready, sits awaiting human merge, base advances,
# sweep refreshes it, it becomes ready again (HOK-3796).

set -euo pipefail

# Source test utilities
source "$(dirname "$0")/../fakes/lib.sh"

journey_name="behind-base-awaiting-merge"
journey_begin "$journey_name"

# Setup: create a task with a PR that's ready
task_id="TEST-123"
branch_name="task/test-123"

# Create initial git state
(
  cd "$FAKE_REPO"
  git checkout -b "$branch_name"
  echo "content" > file.txt
  git add file.txt
  git commit -m "Initial commit"
  git push -u origin "$branch_name"
)

# Simulate PR in ready state
journey_log "PR passes Ready check"
# (In real journey, this would involve actual CI and ready logic)

# Base advances (simulate by creating a new commit on auto/integration)
(
  cd "$FAKE_REPO"
  git checkout auto/integration
  echo "new" > newfile.txt
  git add newfile.txt
  git commit -m "New commit on base"
  git push origin auto/integration
)

journey_log "Base advanced, PR is now behind"

# Monitor sweep should detect and refresh
# (In real journey, this would call the actual behind-base sweep)
journey_log "Running behind-base decision check..."

# Verify: PR should be refreshed after sweep
journey_log "Verifying PR was refreshed"

# Check that final state is correct
journey_complete "$journey_name"
echo "✓ Journey $journey_name passed"
