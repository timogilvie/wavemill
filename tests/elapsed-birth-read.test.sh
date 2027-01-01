#!/usr/bin/env bash
# Replay fixture: elapsed()'s directory-birth lookup survives the GNU `stat -f`
# footgun (HOK-3767).
#
# The incident: `stat -f %B DIR || echo 0` assumed BSD `-f` fails quietly. On
# GNU stat, `-f` means `--file-system`: it prints a filesystem report to
# stdout and only then exits non-zero, so the captured "birth" value was
# multi-line report text, not an integer, and arithmetic on it under `set -u`
# failed. elapsed() now reads birth through wavemill_file_birth, which
# captures each probe separately and validates to a plain integer. This test
# fakes a GNU stat whose `-c %W` (birth) is unsupported and whose `-f` probe
# reproduces the footgun, and asserts elapsed() still prints a number or "—",
# never the filesystem report, and exits 0.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
failures=0
check() {
  if [[ "$2" == "$3" ]]; then echo "PASS: $1"; else echo "FAIL: $1: expected '$3', got '$2'" >&2; failures=$((failures + 1)); fi
}

fakebin="$tmp/bin"
mkdir -p "$fakebin"
cat > "$fakebin/stat" <<'EOF'
#!/usr/bin/env bash
# Fake GNU stat: -c %W (birth) is unsupported on this "filesystem"; -f
# reproduces the real footgun (`-f` means `--file-system`: prints a report to
# stdout, then exits non-zero), regardless of the format string asked for.
flag="$1"; fmt="$2"; path="$3"
if [[ "$flag" == "-c" && "$fmt" == "%W" ]]; then
  echo "stat: invalid option -- 'W'" >&2
  exit 1
fi
if [[ "$flag" == "-f" ]]; then
  printf '  File: "%s"\n' "$path"
  printf '    ID: deadbeefcafe Namelen: 255     Type: ext4\n'
  exit 1
fi
exec /usr/bin/stat "$@"
EOF
chmod +x "$fakebin/stat"

dir="$tmp/worktree"
mkdir -p "$dir"

out="$(
  PATH="$fakebin:$PATH"
  WAVEMILL_SKIP_RELIABILITY_METRIC=1
  set -- test-session "$tmp" ""
  source "$ROOT/shared/lib/wavemill-status.sh" >/dev/null
  trap - EXIT INT TERM
  elapsed "$dir"
)"
rc=$?

check "elapsed() exits 0 even when birth is unreadable" "$rc" "0"
check "elapsed() does not leak the filesystem report" "$out" "${out/File:/}"
if [[ "$out" =~ ^(—|[0-9]+m|[0-9]+h[0-9]+m)$ ]]; then
  echo "PASS: elapsed() returns a number or dash, not the filesystem report (got '$out')"
else
  echo "FAIL: elapsed() returned unexpected value: '$out'" >&2
  failures=$((failures + 1))
fi

(( failures == 0 )) || exit 1
echo "PASS: elapsed() survives the GNU stat -f birth-time footgun"
