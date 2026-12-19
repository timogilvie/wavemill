#!/usr/bin/env bash
# Every tracked executable script names an interpreter this host has.
#
# Nine mill scripts once began with `#!/opt/homebrew/bin/bash`, so on Linux
# `wavemill plan`, the status pane and mill startup could not start at all
# (HOK-3744). CI runs on Linux, so this fails there for any interpreter that
# exists only on a Mac.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
failures=0

while IFS= read -r -d '' entry; do
  mode="${entry%% *}"
  path="${entry#*$'\t'}"
  [[ "$mode" == 100755 ]] || continue
  file="$ROOT/$path"
  [[ -f "$file" ]] || continue
  IFS= read -r first_line < "$file" || true
  [[ "$first_line" == '#!'* ]] || continue

  read -r interpreter arg _ <<<"${first_line#\#!}"
  if [[ "$interpreter" == /usr/bin/env ]]; then
    [[ "$arg" == -S ]] && read -r _ _ arg _ <<<"${first_line#\#!}"
    command -v "$arg" >/dev/null 2>&1 && continue
    echo "FAIL: $path: '$arg' (from $first_line) is not on PATH" >&2
  else
    [[ -x "$interpreter" ]] && continue
    echo "FAIL: $path: interpreter '$interpreter' does not exist on this host; use '#!/usr/bin/env ${interpreter##*/}'" >&2
  fi
  failures=$((failures + 1))
done < <(git -C "$ROOT" ls-files -s -z)

if (( failures > 0 )); then
  echo "FAIL: $failures executable script(s) name an interpreter this host lacks" >&2
  exit 1
fi
echo "PASS: every executable script names an interpreter this host has"
