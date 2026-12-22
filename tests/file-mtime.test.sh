#!/usr/bin/env bash
# wavemill_file_mtime returns a plain epoch on GNU and BSD stat (HOK-3744).
#
# The old `stat -f %m F || stat -c %Y F` chain returned a filesystem report on
# Linux, which killed the status pane under `set -u`. CI runs on Linux, so this
# covers GNU stat there and BSD stat on a Mac.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=../shared/lib/file-mtime.sh
source "$ROOT/shared/lib/file-mtime.sh"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
failures=0
check() {
  if [[ "$2" == "$3" ]]; then echo "PASS: $1"; else echo "FAIL: $1: expected '$3', got '$2'" >&2; failures=$((failures + 1)); fi
}

TZ=UTC touch -t 202001020304.05 "$tmp/known"
check "known mtime is read as epoch seconds" "$(wavemill_file_mtime "$tmp/known")" "1577934245"
check "missing file reads as 0" "$(wavemill_file_mtime "$tmp/missing")" "0"
check "path with spaces is read" "$(touch "$tmp/a b"; v=$(wavemill_file_mtime "$tmp/a b"); [[ "$v" =~ ^[0-9]+$ && "$v" -gt 0 ]] && echo ok)" "ok"

# The status pane does arithmetic on the value under set -u; it must not fail.
check "value is usable in set -u arithmetic" "$(bash -uc 'source "$1"; m=$(wavemill_file_mtime "$2"); echo $(( m - m ))' _ "$ROOT/shared/lib/file-mtime.sh" "$tmp/known")" "0"

(( failures == 0 )) || exit 1
echo "PASS: file mtime reader"
