#!/usr/bin/env bash
# One file-stat reader for mtime, size, and birth (GNU and BSD stat, HOK-3744/3767).
#
# `stat -f %m FILE || stat -c %Y FILE` is wrong on Linux: GNU stat reads -f as
# --file-system, prints a filesystem report for FILE to stdout and only then
# exits non-zero, so the report ("File: ...") lands in the caller's value. On
# the cloud host that killed the status pane under `set -u` on every refresh.
# Capture each attempt separately and accept only a plain integer.
#
# Each function returns 0 on success (exits 0, prints integer), or 0 on failure
# (exits 0, prints "0"); callers never see a non-zero exit.

# wavemill_file_mtime <path>: the mtime in epoch seconds, or 0 when unreadable.
wavemill_file_mtime() {
  local out
  out="$(stat -c %Y "$1" 2>/dev/null)" && [[ "$out" =~ ^[0-9]+$ ]] && { printf '%s\n' "$out"; return 0; }
  out="$(stat -f %m "$1" 2>/dev/null)" && [[ "$out" =~ ^[0-9]+$ ]] && { printf '%s\n' "$out"; return 0; }
  printf '0\n'
}

# wavemill_file_size <path>: the size in bytes, or 0 when unreadable.
wavemill_file_size() {
  local out
  out="$(stat -c %s "$1" 2>/dev/null)" && [[ "$out" =~ ^[0-9]+$ ]] && { printf '%s\n' "$out"; return 0; }
  out="$(stat -f %z "$1" 2>/dev/null)" && [[ "$out" =~ ^[0-9]+$ ]] && { printf '%s\n' "$out"; return 0; }
  printf '0\n'
}

# wavemill_file_birth <path>: the birth/creation time in epoch seconds, or 0 when unreadable or unsupported.
# GNU stat's %W already returns the literal string "0" (not an error) when birth time is not available.
wavemill_file_birth() {
  local out
  out="$(stat -c %W "$1" 2>/dev/null)" && [[ "$out" =~ ^[0-9]+$ ]] && { printf '%s\n' "$out"; return 0; }
  out="$(stat -f %B "$1" 2>/dev/null)" && [[ "$out" =~ ^[0-9]+$ ]] && { printf '%s\n' "$out"; return 0; }
  printf '0\n'
}
