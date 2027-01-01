#!/usr/bin/env bash
# wavemill_file_mtime, wavemill_file_size, wavemill_file_birth return plain epoch/size on GNU and BSD stat (HOK-3744/3767).
#
# The old `stat -f %m F || stat -c %Y F` chain returned a filesystem report on
# Linux, which killed the status pane under `set -u`. CI runs on Linux, so this
# covers GNU stat there and BSD stat on a Mac. This test covers all three file-stat readers.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=../shared/lib/file-stat.sh
source "$ROOT/shared/lib/file-stat.sh"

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
check "value is usable in set -u arithmetic" "$(bash -uc 'source "$1"; m=$(wavemill_file_mtime "$2"); echo $(( m - m ))' _ "$ROOT/shared/lib/file-stat.sh" "$tmp/known")" "0"

# wavemill_file_size tests ("$tmp/known" is an empty file: touch never writes bytes)
check "file size is read correctly" "$(wavemill_file_size "$tmp/known")" "0"
check "missing file size is 0" "$(wavemill_file_size "$tmp/missing")" "0"
check "file size with spaces in path" "$(echo "test" > "$tmp/size test"; wavemill_file_size "$tmp/size test")" "5"
check "file size value is usable in arithmetic" "$(bash -uc 'source "$1"; s=$(wavemill_file_size "$2"); echo $(( s + 0 ))' _ "$ROOT/shared/lib/file-stat.sh" "$tmp/known")" "0"

# wavemill_file_birth tests
# Birth time may or may not be supported depending on the filesystem (ext4
# with statx reports it; some others report 0), so these checks validate
# shape (a non-negative integer usable in arithmetic), not a specific value.
check "file birth returns non-negative integer" "$(v=$(wavemill_file_birth "$tmp/known"); [[ "$v" =~ ^[0-9]+$ ]] && echo ok)" "ok"
check "missing file birth is 0" "$(wavemill_file_birth "$tmp/missing")" "0"
check "file birth with spaces in path" "$(v=$(wavemill_file_birth "$tmp/size test"); [[ "$v" =~ ^[0-9]+$ ]] && echo ok)" "ok"
check "file birth value is usable in arithmetic" "$(bash -uc 'source "$1"; b=$(wavemill_file_birth "$2"); v=$(( b + 0 )); [[ "$v" =~ ^[0-9]+$ ]] && echo ok' _ "$ROOT/shared/lib/file-stat.sh" "$tmp/known")" "ok"

# REQ-F2: a missing path, an empty argument, or a path where every probe
# fails prints 0 and never trips an ERR trap (no `File:`/`ID:` text reaches
# stdout either).
check "empty path argument reads as 0 (mtime)" "$(wavemill_file_mtime "")" "0"
check "empty path argument reads as 0 (size)" "$(wavemill_file_size "")" "0"
check "empty path argument reads as 0 (birth)" "$(wavemill_file_birth "")" "0"
check "unreadable path never trips an ERR trap" "$(bash -c '
  set -Eeuo pipefail
  trap "echo ERR-FIRED >&2" ERR
  source "$1"
  wavemill_file_mtime "$2"
  wavemill_file_size "$2"
  wavemill_file_birth "$2"
' _ "$ROOT/shared/lib/file-stat.sh" "/nonexistent/x" 2>&1)" "$(printf '0\n0\n0')"

# REQ-F3: GNU-first and BSD fallback, using fake `stat` shims so the test
# does not depend on which real `stat` the host happens to have. The GNU
# shim's `-f` reproduces the actual footgun (a filesystem report on stdout,
# then a non-zero exit) to prove it is never the value callers see.
gnu_bin="$tmp/gnu-bin"
mkdir -p "$gnu_bin"
cat > "$gnu_bin/stat" <<'EOF'
#!/usr/bin/env bash
if [[ "$1" == "-f" ]]; then
  printf '  File: "%s"\n    ID: 0 Namelen: 255\n' "$3"
  exit 1
fi
if [[ "$1" == "-c" ]]; then
  case "$2" in
    %Y) echo 111 ;;
    %s) echo 222 ;;
    %W) echo 333 ;;
    *) exit 1 ;;
  esac
  exit 0
fi
exit 1
EOF
chmod +x "$gnu_bin/stat"
check "GNU stat: mtime reads -c value, never the -f footgun" "$(PATH="$gnu_bin:$PATH" wavemill_file_mtime "$tmp/known")" "111"
check "GNU stat: size reads -c value" "$(PATH="$gnu_bin:$PATH" wavemill_file_size "$tmp/known")" "222"
check "GNU stat: birth reads -c value" "$(PATH="$gnu_bin:$PATH" wavemill_file_birth "$tmp/known")" "333"

bsd_bin="$tmp/bsd-bin"
mkdir -p "$bsd_bin"
cat > "$bsd_bin/stat" <<'EOF'
#!/usr/bin/env bash
if [[ "$1" == "-c" ]]; then
  echo "stat: illegal option -- c" >&2
  exit 1
fi
if [[ "$1" == "-f" ]]; then
  case "$2" in
    %m) echo 444 ;;
    %z) echo 555 ;;
    %B) echo 666 ;;
    *) exit 1 ;;
  esac
  exit 0
fi
exit 1
EOF
chmod +x "$bsd_bin/stat"
check "BSD stat: mtime falls back to -f value" "$(PATH="$bsd_bin:$PATH" wavemill_file_mtime "$tmp/known")" "444"
check "BSD stat: size falls back to -f value" "$(PATH="$bsd_bin:$PATH" wavemill_file_size "$tmp/known")" "555"
check "BSD stat: birth falls back to -f value" "$(PATH="$bsd_bin:$PATH" wavemill_file_birth "$tmp/known")" "666"

(( failures == 0 )) || exit 1
echo "PASS: file-stat reader (mtime, size, birth)"
