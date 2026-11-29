#!/usr/bin/env bash
# Plan-to-packet binding helpers (HOK-3099).
#
# When an expanded task packet is regenerated at the plan->code handoff (e.g.
# by recover_missing_expansion_artifact), the approved plan.md is written from
# the pre-expansion description and contradicts the new packet. The coder
# follows the plan; the reviewer grades against the packet; the review loop
# cannot converge (see HOK-2820, PR #94).
#
# This module records the packet bytes each plan was approved against and
# gates the plan->code handoff on that binding. A packet regenerated between
# approval and coding launch invalidates the plan; the stale plan is preserved
# for diagnosis and planning is relaunched through the bounded-retry gate.
#
# HOK-3253: the binding is recorded when an approval REQUEST is published
# (source "preparation", by the monitor's task-input gate), not when the
# approval is accepted. Accepting an approval only annotates the existing
# record (plan_packet_record_approval), so neither the operator accept nor the
# plan->code handoff can re-bless a packet that changed after the request.
#
# Storage per feature dir:
#   .plan-packet-hash   JSON: {"packetHash", "packetKind", "planHash",
#                              "recordedAt", "source", "approvedAt"?,
#                              "approver"?, "packetDigest"?, "rule"?} — source
#                       is "preparation" (approval request published),
#                       "divergence-review" (operator asked to review a
#                       regenerated packet), or the legacy "approval" /
#                       "recovery". Absent = legacy plan (not yet bound).
#   .plan-reapproval-reason   one line: why the next approval request exists
#                       (set when a divergence re-plans; cleared on approval).
#   plan.stale-<epoch>.md   preserved copies of superseded plans.

# Returns 0 iff a sha-256 implementation is available on PATH.
plan_packet_hash_available() {
  command -v sha256sum >/dev/null 2>&1 || command -v shasum >/dev/null 2>&1
}

# Hash bytes on stdin; prints the hex digest.
_plan_packet_sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum | awk '{print $1}'
  else
    shasum -a 256 | awk '{print $1}'
  fi
}

# Hash the task packet in a feature dir. Concatenates every packet file that
# exists in a fixed order (header, details, single) so a regeneration that
# only writes one shape still shifts the hash. Prints "<hash>\t<kind>" where
# kind describes which files contributed ("split", "single", or "mixed").
# Returns 1 when no packet is available or when hashing tools are missing.
plan_packet_current_hash() {
  local feature_dir="$1"
  local header="$feature_dir/task-packet-header.md"
  local details="$feature_dir/task-packet-details.md"
  local single="$feature_dir/task-packet.md"
  local -a files=()
  local has_split=0 has_single=0 hash="" kind=""

  plan_packet_hash_available || return 1

  if [[ -f "$header" && -f "$details" ]]; then
    files+=("$header" "$details")
    has_split=1
  fi
  if [[ -f "$single" ]]; then
    files+=("$single")
    has_single=1
  fi

  (( ${#files[@]} > 0 )) || return 1

  hash="$(cat "${files[@]}" 2>/dev/null | _plan_packet_sha256)"
  [[ -n "$hash" && "$hash" != *[!0-9a-f]* ]] || return 1

  if (( has_split && has_single )); then
    kind="mixed"
  elif (( has_split )); then
    kind="split"
  else
    kind="single"
  fi
  printf '%s\t%s\n' "$hash" "$kind"
  return 0
}

# Hash plan.md (empty when missing or hashing is unavailable).
plan_packet_plan_hash() {
  local feature_dir="$1"
  local plan="$feature_dir/plan.md"

  plan_packet_hash_available || { echo ""; return 0; }
  [[ -f "$plan" ]] || { echo ""; return 0; }
  local hash
  hash="$(cat "$plan" 2>/dev/null | _plan_packet_sha256)"
  [[ -n "$hash" && "$hash" != *[!0-9a-f]* ]] || { echo ""; return 0; }
  echo "$hash"
}

# Record the plan<->packet binding for the current plan.md and packet.
# Best-effort: absent plan/packet, missing hashing tools, or write failures
# never fail the caller. source: "preparation" (approval request published),
# "divergence-review", or the legacy "approval" / "recovery".
# Usage: plan_packet_record_binding <feature_dir> [source]
plan_packet_record_binding() {
  local feature_dir="$1" source="${2:-approval}"
  local marker="$feature_dir/.plan-packet-hash"
  local packet_line packet_hash packet_kind plan_hash tmp

  [[ -d "$feature_dir" ]] || return 0
  plan_packet_hash_available || return 0

  packet_line="$(plan_packet_current_hash "$feature_dir" 2>/dev/null)" || return 0
  packet_hash="${packet_line%%$'\t'*}"
  packet_kind="${packet_line#*$'\t'}"
  [[ -n "$packet_hash" ]] || return 0

  plan_hash="$(plan_packet_plan_hash "$feature_dir")"

  local recorded_at
  recorded_at="$(date -u +"%Y-%m-%dT%H:%M:%SZ" 2>/dev/null || echo "")"

  tmp="$(mktemp "$feature_dir/.plan-packet-hash.tmp.XXXXXX" 2>/dev/null)" || return 0
  if command -v jq >/dev/null 2>&1; then
    jq -cn \
      --arg packetHash "$packet_hash" \
      --arg packetKind "$packet_kind" \
      --arg planHash "$plan_hash" \
      --arg recordedAt "$recorded_at" \
      --arg source "$source" \
      '{packetHash: $packetHash, packetKind: $packetKind, planHash: $planHash, recordedAt: $recordedAt, source: $source}' \
      > "$tmp" 2>/dev/null || { rm -f "$tmp"; return 0; }
  else
    printf '{"packetHash":"%s","packetKind":"%s","planHash":"%s","recordedAt":"%s","source":"%s"}\n' \
      "$packet_hash" "$packet_kind" "$plan_hash" "$recorded_at" "$source" > "$tmp" 2>/dev/null || { rm -f "$tmp"; return 0; }
  fi
  mv "$tmp" "$marker" 2>/dev/null || rm -f "$tmp"
  return 0
}

# Annotate an accepted approval on the existing binding without touching
# packetHash/planHash (HOK-3253): approval accepts what the request showed.
# The annotation adds approvedAt, approver ("human" | "automatic", HOK-3471)
# and packetDigest (the bound packetHash it accepted). A record without
# approver is a legacy human approval.
#
# human (default): best-effort. Falls back to recording a fresh "approval"
#   binding only when no binding was ever recorded (plans published before
#   this gate existed). Never relabels an automatic approval of the same
#   binding as human.
# automatic: strict, returns non-zero without writing on any doubt. It needs a
#   "preparation" binding whose packetHash AND planHash still name the bytes on
#   disk (re-checked here, at acceptance), never creates a binding, writes
#   the rule JSON with the approval, and reads the record back before
#   returning 0.
# Usage: plan_packet_record_approval <feature_dir> [human|automatic] [rule_json]
plan_packet_record_approval() {
  local feature_dir="$1" approver="${2:-human}" rule_json="${3:-}"
  local marker="$feature_dir/.plan-packet-hash"
  local approved_at tmp

  [[ -d "$feature_dir" ]] || return 0
  if [[ "$approver" == "automatic" ]]; then
    _plan_packet_record_automatic_approval "$feature_dir" "$rule_json"
    return $?
  fi
  if [[ -z "$(plan_packet_recorded_packet_hash "$feature_dir")" ]]; then
    plan_packet_record_binding "$feature_dir" "approval"
    return 0
  fi
  command -v jq >/dev/null 2>&1 || return 0
  approved_at="$(date -u +"%Y-%m-%dT%H:%M:%SZ" 2>/dev/null || echo "")"
  tmp="$(mktemp "$feature_dir/.plan-packet-hash.tmp.XXXXXX" 2>/dev/null)" || return 0
  if jq -c --arg approvedAt "$approved_at" '
      if (.approver == "automatic" and (.approvedAt // "") != "") then .
      else . + {approvedAt: $approvedAt, approver: "human", packetDigest: .packetHash} end
    ' "$marker" > "$tmp" 2>/dev/null; then
    mv "$tmp" "$marker" 2>/dev/null || rm -f "$tmp"
  else
    rm -f "$tmp"
  fi
  return 0
}

_plan_packet_record_automatic_approval() {
  local feature_dir="$1" rule_json="$2"
  local marker="$feature_dir/.plan-packet-hash"
  local recorded current plan_recorded plan_current approved_at tmp

  command -v jq >/dev/null 2>&1 || return 1
  plan_packet_hash_available || return 1
  [[ -n "$rule_json" ]] && jq -e 'type == "object" and (.id | type == "string")' <<<"$rule_json" >/dev/null 2>&1 || return 1
  [[ "$(plan_packet_recorded_source "$feature_dir")" == "preparation" ]] || return 1
  recorded="$(plan_packet_recorded_packet_hash "$feature_dir")"
  current="$(plan_packet_current_hash "$feature_dir" 2>/dev/null | awk '{print $1}')"
  [[ -n "$recorded" && "$recorded" == "$current" ]] || return 1
  plan_recorded="$(plan_packet_recorded_plan_hash "$feature_dir")"
  plan_current="$(plan_packet_plan_hash "$feature_dir")"
  [[ -n "$plan_recorded" && "$plan_recorded" == "$plan_current" ]] || return 1

  approved_at="$(date -u +"%Y-%m-%dT%H:%M:%SZ" 2>/dev/null || echo "")"
  [[ -n "$approved_at" ]] || return 1
  tmp="$(mktemp "$feature_dir/.plan-packet-hash.tmp.XXXXXX" 2>/dev/null)" || return 1
  if ! jq -c --arg approvedAt "$approved_at" --argjson rule "$rule_json" \
      '. + {approvedAt: $approvedAt, approver: "automatic", rule: $rule, packetDigest: .packetHash}' \
      "$marker" > "$tmp" 2>/dev/null || ! mv "$tmp" "$marker" 2>/dev/null; then
    rm -f "$tmp"
    return 1
  fi
  jq -e --arg packetHash "$recorded" --arg approvedAt "$approved_at" \
    '.approver == "automatic" and .approvedAt == $approvedAt and .packetDigest == $packetHash and .packetHash == $packetHash and (.rule.id | type == "string")' \
    "$marker" >/dev/null 2>&1
}

# Read the recorded approver: "human" | "automatic" for an accepted approval
# (a legacy accepted record without approver is "human"), empty when the
# binding has not been approved.
plan_packet_recorded_approver() {
  local marker="$1/.plan-packet-hash"
  [[ -f "$marker" ]] || { echo ""; return 0; }
  jq -r 'if (.approvedAt // "") == "" then "" else (.approver // "human") end' "$marker" 2>/dev/null || echo ""
}

# Read the recorded binding source (empty when marker is missing).
plan_packet_recorded_source() {
  local feature_dir="$1"
  local marker="$feature_dir/.plan-packet-hash"

  [[ -f "$marker" ]] || { echo ""; return 0; }
  jq -r '.source // ""' "$marker" 2>/dev/null || echo ""
}

# Exit 0 when the recorded binding exists and names the current packet bytes.
plan_packet_binding_is_current() {
  local feature_dir="$1" recorded current
  recorded="$(plan_packet_recorded_packet_hash "$feature_dir")"
  [[ -n "$recorded" ]] || return 1
  current="$(plan_packet_current_hash "$feature_dir" 2>/dev/null | awk '{print $1}')"
  [[ -n "$current" && "$recorded" == "$current" ]]
}

# Exit 0 when the packet files are strictly newer than plan.md (mtime): the
# packet was (re)written after the plan was, so the plan was not made from it.
plan_packet_packet_newer_than_plan() {
  local feature_dir="$1" plan_mtime packet_mtime
  plan_mtime="$(_plan_packet_mtime "$feature_dir/plan.md")"
  packet_mtime="$(_plan_packet_packet_mtime "$feature_dir")"
  [[ -n "$plan_mtime" && -n "$packet_mtime" ]] && (( packet_mtime > plan_mtime ))
}

# Why the next approval request exists (HOK-3253). Written when a divergence
# re-plans, surfaced in the next request's notes, cleared on approval.
plan_packet_set_reapproval_reason() {
  local feature_dir="$1" reason="$2"
  [[ -d "$feature_dir" && -n "$reason" ]] || return 0
  printf '%s\n' "$reason" > "$feature_dir/.plan-reapproval-reason" 2>/dev/null || true
}

plan_packet_reapproval_reason() {
  local feature_dir="$1"
  head -n 1 "$feature_dir/.plan-reapproval-reason" 2>/dev/null || true
}

plan_packet_clear_reapproval_reason() {
  rm -f "$1/.plan-reapproval-reason" 2>/dev/null || true
}

# Read the recorded packet hash (empty when marker is missing or malformed).
plan_packet_recorded_packet_hash() {
  local feature_dir="$1"
  local marker="$feature_dir/.plan-packet-hash"

  [[ -f "$marker" ]] || { echo ""; return 0; }
  if command -v jq >/dev/null 2>&1; then
    jq -r '.packetHash // ""' "$marker" 2>/dev/null || echo ""
    return 0
  fi
  grep -oE '"packetHash"[[:space:]]*:[[:space:]]*"[0-9a-f]+"' "$marker" 2>/dev/null \
    | sed -E 's/.*"([0-9a-f]+)".*/\1/' | head -1
}

# Read the recorded plan hash (empty when marker is missing or malformed).
plan_packet_recorded_plan_hash() {
  local feature_dir="$1"
  local marker="$feature_dir/.plan-packet-hash"

  [[ -f "$marker" ]] || { echo ""; return 0; }
  if command -v jq >/dev/null 2>&1; then
    jq -r '.planHash // ""' "$marker" 2>/dev/null || echo ""
    return 0
  fi
  grep -oE '"planHash"[[:space:]]*:[[:space:]]*"[0-9a-f]*"' "$marker" 2>/dev/null \
    | sed -E 's/.*"([0-9a-f]*)".*/\1/' | head -1
}

# Compare the recorded binding against the current packet. Prints exactly one
# of:
#   match          - recorded hash matches the current packet
#   mismatch       - a binding was recorded and the packet has since changed
#   legacy         - no binding was recorded (plan predates this gate);
#                    conservatively treat as safe when no in-band regeneration
#                    happened in this handoff
#   legacy_stale   - no binding was recorded AND the packet is newer than
#                    plan.md (mtime fallback), so the plan is likely stale
#   no_packet      - no packet exists to compare against
#   unavailable    - hashing tools are missing
# Returns 0 in all cases; the caller inspects the printed disposition.
plan_packet_check_binding() {
  local feature_dir="$1"
  local marker="$feature_dir/.plan-packet-hash"
  local plan="$feature_dir/plan.md"
  local packet_line current_hash recorded_hash

  if ! plan_packet_hash_available; then
    echo "unavailable"
    return 0
  fi

  packet_line="$(plan_packet_current_hash "$feature_dir" 2>/dev/null)" || {
    echo "no_packet"
    return 0
  }
  current_hash="${packet_line%%$'\t'*}"
  [[ -n "$current_hash" ]] || { echo "no_packet"; return 0; }

  recorded_hash="$(plan_packet_recorded_packet_hash "$feature_dir")"

  if [[ -z "$recorded_hash" ]]; then
    # Legacy plan: no binding was ever recorded. Fall back to mtime: if the
    # packet is meaningfully newer than plan.md, treat as stale.
    if [[ -f "$plan" ]]; then
      local plan_mtime packet_mtime
      plan_mtime="$(_plan_packet_mtime "$plan")"
      packet_mtime="$(_plan_packet_packet_mtime "$feature_dir")"
      if [[ -n "$plan_mtime" && -n "$packet_mtime" ]] && (( packet_mtime > plan_mtime )); then
        echo "legacy_stale"
        return 0
      fi
    fi
    echo "legacy"
    return 0
  fi

  if [[ "$recorded_hash" == "$current_hash" ]]; then
    echo "match"
    return 0
  fi

  echo "mismatch"
  return 0
}

_plan_packet_mtime() {
  local path="$1"
  [[ -f "$path" ]] || { echo ""; return 0; }
  if stat -f '%m' "$path" >/dev/null 2>&1; then
    stat -f '%m' "$path" 2>/dev/null || echo ""
  else
    stat -c '%Y' "$path" 2>/dev/null || echo ""
  fi
}

_plan_packet_packet_mtime() {
  local feature_dir="$1"
  local -a candidates=(
    "$feature_dir/task-packet-header.md"
    "$feature_dir/task-packet-details.md"
    "$feature_dir/task-packet.md"
  )
  local path m best=""

  for path in "${candidates[@]}"; do
    [[ -f "$path" ]] || continue
    m="$(_plan_packet_mtime "$path")"
    [[ -n "$m" ]] || continue
    if [[ -z "$best" ]] || (( m > best )); then
      best="$m"
    fi
  done
  echo "$best"
  return 0
}

# Preserve a stale plan for diagnosis. Renames plan.md to
# plan.stale-<epoch>.md so a re-planned handoff writes a fresh plan.md.
# Best-effort: absent plan is a no-op; rename failures are silent.
plan_packet_preserve_stale_plan() {
  local feature_dir="$1"
  local plan="$feature_dir/plan.md"
  local epoch stale

  [[ -f "$plan" ]] || return 0
  epoch="$(date +%s 2>/dev/null || echo "unknown")"
  stale="$feature_dir/plan.stale-${epoch}.md"
  # If the target already exists (same-second collision) append a suffix.
  if [[ -e "$stale" ]]; then
    stale="$feature_dir/plan.stale-${epoch}-$$.md"
  fi
  mv "$plan" "$stale" 2>/dev/null || return 0
  return 0
}
