#!/usr/bin/env bash
# Args: launch_rc
set -euo pipefail
launch_rc="$1"
count_retry() { echo "counted"; }
(( launch_rc == 3 || launch_rc == 4 )) || count_retry
