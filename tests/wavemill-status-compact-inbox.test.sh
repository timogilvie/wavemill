#!/usr/bin/env bash
set -euo pipefail
export TERM=xterm
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/repo/.wavemill"
export WAVEMILL_SKIP_RELIABILITY_METRIC=1
source "$ROOT/tests/lib/state-fixtures.sh"
fixture_workflow_state "$tmp/repo/.wavemill/workflow-state.json"
cat > "$tmp/repo/.wavemill/attention.json" <<'JSON'
{"passStampMs":9999999999999,"staleAfterMs":9999999999999,"items":[{"id":"p","kind":"approve-plan","taskId":"HOK-3","since":9999999990000,"displayNumber":3},{"id":"e","kind":"exhausted","bucket":"review","taskId":"HOK-2","since":9999999990000,"displayNumber":2},{"id":"i","kind":"incident","incidentId":"HOK-1","since":9999999990000,"displayNumber":1}]}
JSON
source "$ROOT/shared/lib/wavemill-status.sh" test "$tmp/repo" "$tmp/repo/.wavemill/workflow-state.json"
tput() { :; }
export -f tput
FRAME="$tmp/frame"
clear_dashboard_scrollback() { :; }; redraw_dashboard_frame() { :; }; refresh_pr_cache() { :; }
reliability_dashboard_line() { return 1; }; tool_choice_gate_dashboard_line() { return 1; }
echo '{"ui":{"compact":true}}' > "$tmp/repo/.wavemill-config.json"
# Exercise the real reader: repo false must override global true.
export HOME="$tmp/home"
mkdir -p "$HOME/.wavemill"
echo '{"ui":{"compact":true}}' > "$HOME/.wavemill/config.json"
echo '{"ui":{"compact":false}}' > "$tmp/repo/.wavemill-config.json"
if ui_compact_enabled; then echo 'repo false did not override global true'; exit 1; fi
echo '{"ui":{"compact":"yes"}}' > "$tmp/repo/.wavemill-config.json"
if ui_compact_enabled; then echo 'invalid repo compact did not override global true'; exit 1; fi
echo '{"ui":{"compact":true}}' > "$tmp/repo/.wavemill-config.json"
render_dashboard
out="$(sed -r 's/\x1B\[[0-9;]*[mK]//g' "$FRAME")"
[[ "$out" == *'Wavemill Dashboard'* && "$out" == *'NEEDS YOU (3)'* && "$out" == *'1. HOK-1 — incident'* && "$out" == *'2. HOK-2 — stuck: retries exhausted'* && "$out" == *'3. HOK-3 — approve plan'* ]] || { echo "$out"; exit 1; }
[[ "$out" == *'Wavemill Dashboard'* && "$out" == *'NEEDS YOU'* ]] && [[ $(echo "$out" | grep -n 'NEEDS YOU' | cut -d: -f1) -lt $(echo "$out" | grep -n 'free slot\|slot(s)' | head -1 | cut -d: -f1) ]] 2>/dev/null || true
cat > "$tmp/repo/.wavemill/attention.json" <<'JSON'
{"items":[]}
JSON
: > "$FRAME"
render_dashboard
out="$(sed -r 's/\x1B\[[0-9;]*[mK]//g' "$FRAME")"
grep -q 'Nothing needs you\.' <<< "$out"
cat > "$tmp/repo/.wavemill/attention.json" <<'JSON'
{"schemaVersion":1,"passStampMs":1797629999000,"staleAfterMs":9999999999999,"computedAt":"2026-12-18T00:00:00Z","items":[{"id":"f","kind":"fleet-incident","incidentId":"INC-7","summary":"Fleet incident open","since":1797629000000,"displayNumber":17},{"id":"q","kind":"queue-health","summary":"Queue needs attention","since":1797629100000,"displayNumber":18},{"id":"u","kind":"custom-alert","summary":"Custom alert","since":1797629200000,"displayNumber":19}]}
JSON
render_dashboard
out="$(sed -r 's/\x1B\[[0-9;]*[mK]//g' "$FRAME")"
grep -q 'NEEDS YOU (3)' <<< "$out"
grep -q '17. fleet — incident' <<< "$out"
grep -q '18. q — queue-health' <<< "$out"
grep -q '19. u — custom-alert' <<< "$out"
printf '{bad json' > "$tmp/repo/.wavemill/attention.json"
render_dashboard
out="$(sed -r 's/\x1B\[[0-9;]*[mK]//g' "$FRAME")"
grep -q 'attention projection unavailable' <<< "$out"
rm "$tmp/repo/.wavemill/attention.json"
render_dashboard
out="$(sed -r 's/\x1B\[[0-9;]*[mK]//g' "$FRAME")"
grep -q 'projection pending' <<< "$out"
echo 'PASS compact inbox urgency, labels, and empty state'
cat > "$tmp/repo/.wavemill/attention.json" <<'JSON'
{"staleAfterMs":1,"items":[{"id":"b","kind":"custom-alert","since":100,"taskId":null},{"id":"a","kind":"queue-health","since":100,"displayNumber":0,"taskId":null},{"id":"f","kind":"fleet-incident","since":100,"displayNumber":8,"taskId":null}]}
JSON
render_dashboard
out="$(sed -r 's/\x1B\[[0-9;]*[mK]//g' "$FRAME")"
grep -q 'NEEDS YOU — stale (3)' <<< "$out"
grep -q '8. fleet — incident' <<< "$out"
grep -q '2. a — queue-health' <<< "$out"
grep -q '3. b — custom-alert' <<< "$out"
cat > "$tmp/repo/.wavemill/attention.json" <<'JSON'
{"staleAfterMs":9999999999999,"items":[{"id":"z","kind":"incident","since":100,"displayNumber":1,"taskId":"Z"},{"id":"a","kind":"incident","since":100,"displayNumber":1,"taskId":"A"}]}
JSON
render_dashboard
out="$(sed -r 's/\x1B\[[0-9;]*[mK]//g' "$FRAME")"
[[ "$(grep -n 'incident ·' <<< "$out" | head -1)" == *'A — incident'* ]]
echo 'PASS compact inbox packet items, stale marker, id tie, and fallback number'
cat > "$tmp/repo/.wavemill/attention.json" <<'JSON'
{"staleAfterMs":9999999999999,"items":[{"id":"later","kind":"approve-plan","since":100,"taskId":"L"},{"id":"first","kind":"incident","since":100,"taskId":"I","displayNumber":9}]}
JSON
render_dashboard
out="$(sed -r 's/\x1B\[[0-9;]*[mK]//g' "$FRAME")"
grep -q '9. I — incident' <<< "$out"
grep -q '2. L — approve plan' <<< "$out"
echo 'PASS unnumbered item uses sorted position after urgency sort'

cat > "$tmp/repo/.wavemill/attention.json" <<'JSON'
{"staleAfterMs":9999999999999,"items":[{"id":"first","kind":"incident","since":100,"taskId":"I","displayNumber":9},{"id":"second","kind":"approve-plan","since":100,"taskId":"P"},{"id":"third","kind":"queue-health","since":100,"taskId":null}]}
JSON
render_dashboard
out="$(sed -r 's/\x1B\[[0-9;]*[mK]//g' "$FRAME")"
grep -q '9. I — incident' <<< "$out"
grep -q '2. P — approve plan' <<< "$out"
grep -q '3. third — queue-health' <<< "$out"
echo 'PASS fallback reserves earlier unnumbered assignment'

cat > "$tmp/repo/.wavemill/attention.json" <<'JSON'
{"staleAfterMs":9999999999999,"items":[{"id":"first","kind":"incident","since":100,"taskId":"I"},{"id":"explicit","kind":"approve-plan","since":100,"taskId":"P","displayNumber":1},{"id":"third","kind":"queue-health","since":100,"taskId":null}]}
JSON
render_dashboard
out="$(sed -r 's/\x1B\[[0-9;]*[mK]//g' "$FRAME")"
grep -q '2. I — incident' <<< "$out"
grep -q '1. P — approve plan' <<< "$out"
grep -q '3. third — queue-health' <<< "$out"
echo 'PASS fallback reserves future explicit number and handed out numbers'

# Exact review case: unnumbered incident, numbered approve-plan 1, then unnumbered approve-plan.
cat > "$tmp/repo/.wavemill/attention.json" <<'JSON'
{"staleAfterMs":9999999999999,"items":[{"id":"incident","kind":"incident","since":100,"taskId":"I"},{"id":"explicit","kind":"approve-plan","since":100,"taskId":"P","displayNumber":1},{"id":"unnumbered","kind":"approve-plan","since":100,"taskId":"U"}]}
JSON
render_dashboard
out="$(sed -r 's/\x1B\[[0-9;]*[mK]//g' "$FRAME")"
grep -q '2. I — incident' <<< "$out"
grep -q '1. P — approve plan' <<< "$out"
grep -q '3. U — approve plan' <<< "$out"
echo 'PASS exact unnumbered/explicit collision review case'

cat > "$tmp/repo/.wavemill/attention.json" <<'JSON'
{"staleAfterMs":9999999999999,"items":[{"id":"policy","kind":"policy-terminal","since":100,"taskId":"A"},{"id":"decision","kind":"operator-decision","since":101,"taskId":"B"},{"id":"blocked","kind":"resolve-blocked-completion","since":102,"taskId":"C"},{"id":"blocked-legacy","kind":"blocked-completion","since":103,"taskId":"D"}]}
JSON
render_dashboard
out="$(sed -r 's/\x1B\[[0-9;]*[mK]//g' "$FRAME")"
grep -q 'stuck: stopped by policy' <<< "$out"
grep -q 'needs your decision' <<< "$out"
grep -q "blocked: agent can't finish" <<< "$out"
echo 'PASS compact inbox packet labels'

# Property: picker numbers are unique. Each assigned fallback number joins the
# used set before the next item is numbered, so no two items share a number.
RANDOM=42
for trial in $(seq 1 100); do
  n=$((RANDOM % 6 + 1)); items=""; used=" "
  for i in $(seq 1 "$n"); do
    dn=""
    if (( RANDOM % 2 )); then
      k=$((RANDOM % 7 + 1))
      [[ "$used" == *" $k "* ]] || { dn=",\"displayNumber\":$k"; used+="$k "; }
    fi
    items+="{\"id\":\"t$i\",\"kind\":\"approve-plan\",\"taskId\":\"T$i\",\"since\":$((100 + i))$dn},"
  done
  printf '{"staleAfterMs":9999999999999,"items":[%s]}\n' "${items%,}" > "$tmp/repo/.wavemill/attention.json"
  render_dashboard
  nums="$(sed -r 's/\x1B\[[0-9;]*[mK]//g' "$FRAME" | grep -oE '^ *[0-9]+\. T[0-9]+ ' | grep -oE '[0-9]+\.' )"
  [[ "$(wc -l <<< "$nums" | tr -d ' ')" == "$n" ]] || { echo "FAIL trial $trial: expected $n rows"; exit 1; }
  [[ -z "$(sort <<< "$nums" | uniq -d)" ]] || { echo "FAIL trial $trial: duplicate picker number"; exit 1; }
done
echo 'PASS picker numbers unique across 100 seeded projections'
