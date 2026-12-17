#!/usr/bin/env bash
# Args: a streak
set -euo pipefail
a="$1" streak="$2"
if (( a > 0 && streak >= a )); then
  echo "limit"
fi
