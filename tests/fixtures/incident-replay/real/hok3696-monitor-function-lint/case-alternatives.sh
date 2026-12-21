#!/usr/bin/env bash
# Args: state
set -euo pipefail
case "$1" in
  settled|inactive|advanced) echo "listed" ;;
  *) echo "default" ;;
esac
