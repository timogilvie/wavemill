#!/usr/bin/env bash
# One file-mtime reader for GNU and BSD stat (HOK-3744).
#
# `stat -f %m FILE || stat -c %Y FILE` is wrong on Linux: GNU stat reads -f as
# --file-system, prints a filesystem report for FILE to stdout and only then
# exits non-zero, so the report ("File: ...") lands in the caller's value. On
# the cloud host that killed the status pane under `set -u` on every refresh.
# Capture each attempt separately and accept only a plain integer.

# wavemill_file_mtime <path>: the mtime in epoch seconds, or 0 when unreadable.
wavemill_file_mtime() {
  local out
  out="$(stat -c %Y "$1" 2>/dev/null)" && [[ "$out" =~ ^[0-9]+$ ]] && { printf '%s\n' "$out"; return 0; }
  out="$(stat -f %m "$1" 2>/dev/null)" && [[ "$out" =~ ^[0-9]+$ ]] && { printf '%s\n' "$out"; return 0; }
  printf '0\n'
}
