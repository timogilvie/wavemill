#!/usr/bin/env bash
# HOK-3517 replay: a refused head remains evidence while its remediation coder runs.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
MONITOR_SCRIPT_FILE="$REPO_DIR/shared/lib/wavemill-monitor.sh"
source "$REPO_DIR/shared/lib/wavemill-common.sh"

extract_function() {
  awk -v name="$1" '
    function delta(s, o, c) { s=$0; gsub(/"([^"\\]|\\.)*"/, "\"\"", s); gsub(/\047([^\047\\]|\\.)*\047/, "\047\047", s); o=gsub(/\{/, "{", s); c=gsub(/\}/, "}", s); return o-c }
    $0 ~ "^" name "\\(\\)[[:space:]]*\\{" { capture=1; depth=0 }
    capture { print; depth+=delta(); if (depth==0) exit }
  ' "$MONITOR_SCRIPT_FILE"
}
for fn in read_stage_status check_stage_complete check_stage_awaiting_user check_stage_aborted review_result_has_final_evidence _persist_phase resolve_phase; do
  eval "$(extract_function "$fn")"
done

fixture="$REPO_DIR/tests/fixtures/incident-replay/real/hok3517-post-refusal-phase/incident.json"
jq -e '.incident.metadata.refusedHeadPrefix == "a814ea83" and .incident.metadata.coderLaunchedAt == "2026-12-03T22:04:19-05:00"' "$fixture" >/dev/null

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
wt="$tmp/worktree"
git init -q "$wt"
git -C "$wt" config user.name replay
git -C "$wt" config user.email replay@example.invalid
mkdir -p "$wt/features/replay"
printf 'refused head\n' > "$wt/file"
git -C "$wt" add .
git -C "$wt" commit -qm 'refused head a814ea83'
head="$(git -C "$wt" rev-parse HEAD)"
fd="$wt/features/replay"
jq -n --arg head "$head" '{stage:"review",status:"failed",artifacts:{reviewHeadSha:$head}}' > "$fd/.review-result.json"
jq -n '{stage:"coding",status:"running"}' > "$fd/.coding-result.json"
[[ "$(resolve_phase "$fd")" == coding ]] || { echo 'expected active remediation phase coding' >&2; exit 1; }
echo 'PASS HOK-3517 refused head with relaunch resolves to coding'
