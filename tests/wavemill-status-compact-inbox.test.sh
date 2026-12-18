#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/repo/.wavemill"
echo '{}' > "$tmp/repo/.wavemill/workflow-state.json"
cat > "$tmp/repo/.wavemill/attention.json" <<'JSON'
{"passStampMs":9999999999999,"staleAfterMs":9999999999999,"items":[{"id":"p","kind":"approve-plan","taskId":"HOK-3","since":9999999990000},{"id":"e","kind":"exhausted","bucket":"review","taskId":"HOK-2","since":9999999990000},{"id":"i","kind":"incident","incidentId":"HOK-1","since":9999999990000}]}
JSON
source "$ROOT/shared/lib/wavemill-status.sh" test "$tmp/repo" "$tmp/repo/.wavemill/workflow-state.json"
FRAME="$tmp/frame"
ui_compact_enabled() { return 0; }
render_needs_you_section
out="$(sed -r 's/\x1B\[[0-9;]*[mK]//g' "$FRAME")"
[[ "$out" == *'1. HOK-1 — incident'* && "$out" == *'2. HOK-2 — stuck: review exhausted'* && "$out" == *'3. HOK-3 — approve plan'* ]] || { echo "$out"; exit 1; }
cat > "$tmp/repo/.wavemill/attention.json" <<'JSON'
{"items":[]}
JSON
: > "$FRAME"
render_needs_you_section
grep -q 'Nothing needs you\.' "$FRAME"
echo 'PASS compact inbox urgency, labels, and empty state'
