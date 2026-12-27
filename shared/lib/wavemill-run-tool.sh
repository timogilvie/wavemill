#!/usr/bin/env bash
# Single TypeScript tool launcher (HOK-3692).
#
# This file is the one source of truth for wavemill_tool_path and
# wavemill_run_tool.  It is sourced by wavemill-common.sh, agent-adapters.sh,
# deps-drift.sh, and task-progress.sh so each has the full implementation
# regardless of source order.  The declare -F guard on wavemill_run_tool lets
# test suites inject a stub without being overwritten by a later source.

# Compute this file's directory and the canonical install root (shared/lib/../..)
# once at source time so wavemill_tool_path never has un-resolved /../ segments.
_wrt_lib_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
_wrt_install_dir="$(cd "${_wrt_lib_dir}/../.." && pwd)"

# Resolve an install-relative tool path.  Honours TOOLS_DIR so test harnesses
# can inject fakes without disturbing the install path.
# Default install root is shared/lib/../.. (the repository root in development).
wavemill_tool_path() {
  local tool="${1:?wavemill_tool_path requires a tool name}"
  printf '%s/%s\n' "${TOOLS_DIR:-${WAVEMILL_INSTALL_DIR:-${_wrt_install_dir}}/tools}" "$tool"
}

# Single TypeScript tool launcher. Guard allows test-suite overrides.
# Usage: wavemill_run_tool <tool-basename.ts | /absolute/path.ts> [args...]
declare -F wavemill_run_tool >/dev/null 2>&1 || \
wavemill_run_tool() {
  local tool_name="${1:?wavemill_run_tool requires a tool basename}"
  shift
  local cli
  if [[ "$tool_name" == /* ]]; then
    cli="$tool_name"
  else
    cli="$(wavemill_tool_path "$tool_name")"
  fi
  # Resolve symlinks: Node sets import.meta.url to the real path, so
  # process.argv[1] must also be the real path for the is-main-module check.
  # This applies to both basenames (resolved through TOOLS_DIR, which may be a
  # symlink tree) and absolute paths passed directly.
  cli="$(realpath "$cli" 2>/dev/null || echo "$cli")"
  node --experimental-strip-types --no-warnings "$cli" "$@"
}
