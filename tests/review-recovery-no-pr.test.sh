#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MONITOR="$ROOT/shared/lib/wavemill-monitor.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

extract() {
  awk -v name="$1" '
    function delta(line, stripped, opens, closes) {
      stripped = line
      gsub(/"([^"\\]|\\.)*"/, "\"\"", stripped)
      gsub(/\047([^\047\\]|\\.)*\047/, "\047\047", stripped)
      opens = gsub(/\{/, "{", stripped)
      closes = gsub(/\}/, "}", stripped)
      return opens - closes
    }
    $0 ~ "^" name "\\(\\)[[:space:]]*\\{" { capture=1; depth=0 }
    capture { print; depth += delta($0); if (depth == 0) exit }
  ' "$MONITOR"
}

for fn in review_recovery_pr_json review_recovery_write_audit review_recovery_running_artifacts_json review_recovery_coordinator_locked; do
  extract "$fn"
  printf '\n'
done > "$TMP/functions.sh"
source "$TMP/functions.sh"
source "$ROOT/shared/lib/transient-marker.sh"
source "$ROOT/shared/lib/condition-reconciler.sh"
monitor_command_timestamp() { printf '2026-12-04T10:00:00Z'; }

for value in '' 'abc' '#123' ' 123 '; do
  [[ "$(review_recovery_pr_json "$value")" == null ]]
done
[[ "$(review_recovery_pr_json 123)" == 123 ]]

mkdir -p "$TMP/feature"
review_recovery_write_audit "$TMP/feature" HOK-3591 '' retry infra '{"status":"failed"}' '{}' 
[[ "$(jq -r '.prNumber' "$TMP/feature/.review-rerun-request.json")" == null ]]
for value in '' 123 junk; do
  result="$(review_recovery_running_artifacts_json '{"artifacts":{}}' "$value" infra 1 '{}')"
  [[ "$(jq -r '.prNumber' <<<"$result")" == "$(review_recovery_pr_json "$value")" ]]
done

# Exercise every terminal branch with marker writes that snapshot the current
# review identity, then reconcile twice. The marker must snapshot the restored
# result and remain present until a new review result arrives.
read_stage_status() { jq -r '.status // empty' "$1/.review-result.json"; }
review_recovery_contract_payload() { printf '{"model":"test-model","agent":"claude","provider":"anthropic"}'; }
review_recovery_restore_terminal_result() {
  local dir="$1"; jq -n '{status:"failed",startedAt:"terminal",finishedAt:"terminal",artifacts:{type:"review"}}' > "$dir/.review-result.json"
}
bounded_retry_mark_exhausted() { :; }
escalate_operator_attention() {
  local dir="$1"
  marker_write "$dir/.needs-attention" --kind ready-attention --head "$(git -C "$dir" rev-parse HEAD)" \
    --reason "recovery exhausted" --expires-on "head,operator-event,review-artifact" --review-artifact
}
bounded_retry_gate() { printf '%s\n' "$TEST_RETRY_DISPOSITION"; }
bounded_retry_count() { printf '1'; }
failure_policy_decide() { printf '%s\n' "$TEST_POLICY_JSON"; }
review_recovery_native_timeout_repeat() { [[ "$TEST_BRANCH" == repeat ]]; }
review_result_review_head_sha() { printf 'head-a'; }
review_infra_recovery_next_action() { printf 'manual re-review required'; }
log() { :; }
log_warn() { :; }
_challenge_side_for_issue() { :; }

reconcile_twice() {
  local dir="$1" expected
  STATE_FILE="$TMP/state.json"
  jq -n --arg issue HOK-3591 '{tasks:{($issue):{status:"active",phase:"review"}}}' > "$STATE_FILE"
  for _ in 1 2; do
    condition_reconcile_task HOK-3591 "$dir" "$dir"
    [[ -f "$dir/.needs-attention" ]] || return 1
  done
}
for branch in policy repeat exhausted; do
  dir="$TMP/$branch"
  mkdir -p "$dir"
  git -C "$dir" init -q
  git -C "$dir" -c user.email=test@example.invalid -c user.name=test commit --allow-empty -qm fixture
  jq -n '{status:"failed",startedAt:"original",finishedAt:"original",artifacts:{type:"review",reviewToolError:"tool error"}}' > "$dir/.review-result.json"
  TEST_BRANCH="$branch" TEST_RETRY_DISPOSITION=exhausted
  TEST_POLICY_JSON='{"class":"terminal","nextAction":"manual re-review required"}'
  category=review-tool-error
  [[ "$branch" != repeat ]] || category=native-review-timeout
  [[ "$branch" != exhausted ]] || { TEST_POLICY_JSON='{"class":"retryable"}'; category=provider-credit-exhausted; }
  review_recovery_coordinator_locked HOK-3591 slug task "$TMP" branch base '' "$dir" error infra "$category" head 1 >/dev/null 2>&1 || true
  reconcile_twice "$dir"
done
printf 'review recovery no-PR serialization checks passed\n'
