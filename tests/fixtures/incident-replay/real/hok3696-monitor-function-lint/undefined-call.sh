#!/usr/bin/env bash
# Args: whether to take the branch with the undefined call (yes|no). The call
# discards its status and stderr, as the monitor's own ticks do.
set -euo pipefail
if [[ "$1" == "yes" ]]; then
  no_such_fn secret-argument 2>/dev/null || true
fi
echo "survived"
