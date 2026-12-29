#!/usr/bin/env bash
# Shared wall clock for the journey runner and its child harness.
journey_timing_now_ms() {
  if command -v perl >/dev/null 2>&1; then
    perl -MTime::HiRes=time -e 'printf("%d", time()*1000)'
  elif command -v node >/dev/null 2>&1; then
    node -e 'process.stdout.write(String(Date.now()))'
  else
    # Second-granularity fallback keeps timing arithmetic safe under set -e
    # when neither perl nor node is on PATH; CI runners always have node.
    printf '%d' "$(( $(date +%s) * 1000 ))"
  fi
}
