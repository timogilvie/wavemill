#!/usr/bin/env bash
# Agent Adapter Library
# Abstracts agent-specific launch patterns so the orchestrator and mill
# scripts don't need to know how each agent CLI works.
#
# Adding a new agent: add a case block in each function below.
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
source "$script_dir/routing-emitter.sh"
# shellcheck source=terminal-backend.sh
source "$script_dir/terminal-backend.sh"
# shellcheck source=task-identity.sh
source "$script_dir/task-identity.sh"
# shellcheck source=session-ownership.sh
source "$script_dir/session-ownership.sh"
# shellcheck source=task-worktree-resolver.sh
source "$script_dir/task-worktree-resolver.sh"

agent_tmux_target() {
  local session="$1" window="$2"
  [[ -n "$window" ]] || return 1
  case "$window" in
    @*|*:*) printf '%s\n' "$window" ;;
    *) printf '%s:%s\n' "$session" "$window" ;;
  esac
}

agent_repo_env_bootstrap_command() {
  local repo_dir="$1"
  local env_file="$repo_dir/.env"
  [[ -f "$env_file" ]] || return 0
  printf 'set -a; source %q; set +a\n' "$env_file"
}

agent_hydrate_repo_env_in_pane() {
  local target="$1" repo_dir="$2"
  local bootstrap_cmd
  bootstrap_cmd="$(agent_repo_env_bootstrap_command "$repo_dir")"
  [[ -n "$bootstrap_cmd" ]] || return 0
  tmux send-keys -t "$target" "$bootstrap_cmd" C-m
}

# Print shell exports that place Wavemill's execution-time tmux guard ahead of
# PATH for an agent process and every nested script it launches.
agent_tmux_guard_export_command() {
  local target="$1" session="$2" issue="$3" agent_cmd="$4"
  local adapter_dir guard_dir real_tmux control_socket
  local guard_dir_q real_tmux_q control_socket_q session_q issue_q agent_q

  adapter_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  guard_dir="${adapter_dir%/lib}/agent-bin"
  [[ -x "$guard_dir/tmux" ]] || {
    echo "Error: Wavemill tmux guard is not executable: $guard_dir/tmux" >&2
    return 1
  }
  real_tmux="$(term_resolve_real_tmux || true)"
  [[ -n "$real_tmux" ]] || {
    echo "Error: real tmux executable not found (term_resolve_real_tmux)" >&2
    return 1
  }
  control_socket="$(tmux display-message -p -t "$target" '#{socket_path}' 2>/dev/null || true)"
  if [[ -z "$control_socket" ]]; then
    control_socket="${TMUX:-}"
    control_socket="${control_socket%%,*}"
  fi

  printf -v guard_dir_q '%q' "$guard_dir"
  printf -v real_tmux_q '%q' "$real_tmux"
  printf -v control_socket_q '%q' "$control_socket"
  printf -v session_q '%q' "$session"
  printf -v issue_q '%q' "$issue"
  printf -v agent_q '%q' "$agent_cmd"
  printf 'export WAVEMILL_REAL_TMUX=%s WAVEMILL_CONTROL_TMUX_SOCKET=%s WAVEMILL_SESSION=%s WAVEMILL_ISSUE=%s WAVEMILL_AGENT=%s; export PATH=%s:"$PATH";' \
    "$real_tmux_q" "$control_socket_q" "$session_q" "$issue_q" "$agent_q" "$guard_dir_q"
}

agent_send_tmux_guarded_command() {
  local target="$1" command_text="$2" guard_exports="$3"
  tmux send-keys -t "$target" -l -- "$guard_exports $command_text"
  tmux send-keys -t "$target" C-m
}

# ============================================================================
# AGENT RESOLUTION
# ============================================================================

# Resolve the agent CLI command for a given model ID and phase using the
# shared TypeScript resolver. AGENT_CMD is not allowed to override the result.
# Args: $1 = model ID, $2 = phase (planning|coding|review)
# Prints: agent command name (e.g. "claude", "codex")
AGENT_RESOLVE_LAST_DIAGNOSTIC=""
AGENT_RESOLVE_LAST_BATCH_JSON=""
# Typed refusal fields from the last agent_resolve_from_model failure
# (HOK-3142): the resolver reason (e.g. uncertified), the certification status
# (e.g. missing_live_canary), and the certify command ("" when unavailable).
# Like AGENT_RESOLVE_LAST_DIAGNOSTIC they only reach the caller when the
# function runs in the caller's shell — redirect stdout to a file instead of
# capturing it with $(...) when the caller needs them.
AGENT_RESOLVE_LAST_REASON=""
AGENT_RESOLVE_LAST_CERTIFICATION=""
AGENT_RESOLVE_LAST_CERTIFY=""

# HOK-3654: build the diagnostic line emitted when the resolver exits non-zero
# with empty stderr. The reason field is intentionally empty — a crashed
# resolver cannot say why the model is unlaunchable. The certification is
# resolver-failed so failure_policy_decide routes it to coding-launch-resolver
# (transient retry) rather than coding-launch-refused (reroute / needs-user).
# Signals above 128 are decoded from rc (rc = 128 + signum, signum 1-15).
# Args: $1 = model, $2 = phase, $3 = exit code
_agent_resolve_failed_diagnostic() {
  local model="$1" phase="$2" rc="$3"
  local signal="none"
  if (( rc > 128 )); then
    local signum=$(( rc - 128 ))
    local -a sig_names=("" HUP INT QUIT ILL TRAP ABRT BUS FPE KILL USR1 SEGV USR2 PIPE ALRM TERM)
    if (( signum >= 1 && signum < ${#sig_names[@]} )); then
      signal="${sig_names[$signum]}"
    else
      signal="SIG$signum"
    fi
  fi
  printf '[agent-resolution] model=%s phase=%s provider=unknown reason= certification=resolver-failed certify="unavailable" exit=%s signal=%s\n' \
    "$model" "$phase" "$rc" "$signal"
}

# HOK-3654: parse the typed fields from a single agent-resolution diagnostic
# line and populate AGENT_REFUSAL_LAST_{REASON,CERTIFICATION,CERTIFY,PROVIDER}.
# This is the shared extraction site; callers (launch_remediation_agent) use
# this instead of a private `reason=` regex so the guard has exactly one site.
# Args: $1 = diagnostic line
agent_parse_refusal_line() {
  local line="${1:-}"
  local certify_re='certify="([^"]*)"'
  AGENT_REFUSAL_LAST_REASON=""
  AGENT_REFUSAL_LAST_CERTIFICATION=""
  AGENT_REFUSAL_LAST_CERTIFY=""
  AGENT_REFUSAL_LAST_PROVIDER=""
  # A native preflight line carries the typed refusal kind in `code=` and
  # human prose in `reason=`; the resolver line carries the kind in `reason=`.
  if [[ "$line" =~ (^|[[:space:]])code=([^[:space:]]+) ]]; then
    AGENT_REFUSAL_LAST_REASON="${BASH_REMATCH[2]}"
  elif [[ "$line" =~ (^|[[:space:]])reason=([^[:space:]]*) ]]; then
    AGENT_REFUSAL_LAST_REASON="${BASH_REMATCH[2]}"
  fi
  if [[ "$line" =~ (^|[[:space:]])certification=([^[:space:]]+) ]]; then
    AGENT_REFUSAL_LAST_CERTIFICATION="${BASH_REMATCH[2]}"
  fi
  if [[ "$line" =~ $certify_re ]]; then
    AGENT_REFUSAL_LAST_CERTIFY="${BASH_REMATCH[1]}"
  fi
  [[ "$AGENT_REFUSAL_LAST_CERTIFY" == "unavailable" ]] && AGENT_REFUSAL_LAST_CERTIFY=""
  if [[ "$line" =~ (^|[[:space:]])provider=([^[:space:]]+) ]]; then
    AGENT_REFUSAL_LAST_PROVIDER="${BASH_REMATCH[2]}"
  fi
  return 0
}

# Populate the AGENT_RESOLVE_LAST_{REASON,CERTIFICATION,CERTIFY} fields.
# Prefers the resolver's structured JSON; falls back to the stable key=value
# diagnostic format for shell-side failures (missing tsx, mktemp, ...).
# Args: $1 = resolver JSON (may be empty), $2 = diagnostic line
_agent_resolve_capture_refusal() {
  local json="${1:-}" diagnostic="${2:-}"
  local certify_re='certify="([^"]*)"'
  AGENT_RESOLVE_LAST_REASON=""
  AGENT_RESOLVE_LAST_CERTIFICATION=""
  AGENT_RESOLVE_LAST_CERTIFY=""
  if [[ -n "$json" ]] && command -v jq >/dev/null 2>&1; then
    AGENT_RESOLVE_LAST_REASON="$(printf '%s' "$json" | jq -r 'if type == "object" and .ok == false then (.reason // empty) else empty end' 2>/dev/null || true)"
    AGENT_RESOLVE_LAST_CERTIFICATION="$(printf '%s' "$json" | jq -r 'if type == "object" and .ok == false then (.certificationStatus // empty) else empty end' 2>/dev/null || true)"
    AGENT_RESOLVE_LAST_CERTIFY="$(printf '%s' "$json" | jq -r 'if type == "object" and .ok == false then (.certifyCommand // empty) else empty end' 2>/dev/null || true)"
  fi
  if [[ -z "$AGENT_RESOLVE_LAST_REASON" && "$diagnostic" =~ (^|[[:space:]])reason=([^[:space:]]+) ]]; then
    AGENT_RESOLVE_LAST_REASON="${BASH_REMATCH[2]}"
  fi
  if [[ -z "$AGENT_RESOLVE_LAST_CERTIFICATION" && "$diagnostic" =~ (^|[[:space:]])certification=([^[:space:]]+) ]]; then
    AGENT_RESOLVE_LAST_CERTIFICATION="${BASH_REMATCH[2]}"
  fi
  if [[ -z "$AGENT_RESOLVE_LAST_CERTIFY" && "$diagnostic" =~ $certify_re ]]; then
    AGENT_RESOLVE_LAST_CERTIFY="${BASH_REMATCH[1]}"
  fi
  [[ "$AGENT_RESOLVE_LAST_CERTIFY" == "unavailable" ]] && AGENT_RESOLVE_LAST_CERTIFY=""
  return 0
}

agent_resolve_from_model() {
  local model="$1"
  local phase="$2"
  local repo_dir="${REPO_DIR:-$(pwd)}"
  local tools_dir="${TOOLS_DIR:-$(agent_wavemill_tools_dir)}"
  local resolver_tool="$tools_dir/resolve-model-agent.ts"
  local stderr_file="" json_output="" agent="" diagnostic=""
  AGENT_RESOLVE_LAST_DIAGNOSTIC=""
  _agent_resolve_capture_refusal "" ""

  if [[ -z "$model" ]]; then
    AGENT_RESOLVE_LAST_DIAGNOSTIC="[agent-resolution] model=(empty) phase=${phase:-unknown} provider=unknown reason=invalid-model-id certification=invalid-model-id certify=\"unavailable\""
    echo "$AGENT_RESOLVE_LAST_DIAGNOSTIC" >&2
    _agent_resolve_capture_refusal "" "$AGENT_RESOLVE_LAST_DIAGNOSTIC"
    return 1
  fi
  if [[ ! "$model" =~ ^[A-Za-z0-9._/-]+(\[[A-Za-z0-9._-]+\])?$ ]]; then
    AGENT_RESOLVE_LAST_DIAGNOSTIC="[agent-resolution] model=$model phase=${phase:-unknown} provider=unknown reason=invalid-model-id certification=invalid-model-id certify=\"unavailable\""
    echo "$AGENT_RESOLVE_LAST_DIAGNOSTIC" >&2
    _agent_resolve_capture_refusal "" "$AGENT_RESOLVE_LAST_DIAGNOSTIC"
    return 1
  fi
  case "$phase" in
    planning|coding|review) ;;
    *)
      AGENT_RESOLVE_LAST_DIAGNOSTIC="[agent-resolution] model=$model phase=${phase:-unknown} provider=unknown reason=invalid-model-id certification=invalid-phase certify=\"unavailable\""
      echo "$AGENT_RESOLVE_LAST_DIAGNOSTIC" >&2
      _agent_resolve_capture_refusal "" "$AGENT_RESOLVE_LAST_DIAGNOSTIC"
      return 1
      ;;
  esac
  if ! command -v jq >/dev/null 2>&1; then
    AGENT_RESOLVE_LAST_DIAGNOSTIC="[agent-resolution] model=$model phase=$phase provider=unknown reason=invalid-model-id certification=missing-jq certify=\"unavailable\""
    echo "$AGENT_RESOLVE_LAST_DIAGNOSTIC" >&2
    _agent_resolve_capture_refusal "" "$AGENT_RESOLVE_LAST_DIAGNOSTIC"
    return 1
  fi
  if ! agent_model_helper_available; then
    AGENT_RESOLVE_LAST_DIAGNOSTIC="[agent-resolution] model=$model phase=$phase provider=unknown reason=invalid-model-id certification=missing-tsx certify=\"unavailable\""
    echo "$AGENT_RESOLVE_LAST_DIAGNOSTIC" >&2
    _agent_resolve_capture_refusal "" "$AGENT_RESOLVE_LAST_DIAGNOSTIC"
    return 1
  fi

  stderr_file="$(mktemp "${TMPDIR:-/tmp}/agent-resolve-stderr.XXXXXX")" || {
    AGENT_RESOLVE_LAST_DIAGNOSTIC="[agent-resolution] model=$model phase=$phase provider=unknown reason=invalid-model-id certification=mktemp-failed certify=\"unavailable\""
    echo "$AGENT_RESOLVE_LAST_DIAGNOSTIC" >&2
    _agent_resolve_capture_refusal "" "$AGENT_RESOLVE_LAST_DIAGNOSTIC"
    return 1
  }

  json_output="$(cd "$repo_dir" 2>/dev/null && agent_run_tsx_tool "$resolver_tool" --model "$model" --phase "$phase" --repo "$repo_dir" 2>"$stderr_file")"
  local rc=$?
  if [[ -s "$stderr_file" ]]; then
    diagnostic="$(cat "$stderr_file")"
  fi
  rm -f "$stderr_file"

  if [[ "$rc" -ne 0 ]]; then
    AGENT_RESOLVE_LAST_DIAGNOSTIC="${diagnostic:-$(_agent_resolve_failed_diagnostic "$model" "$phase" "$rc")}"
    [[ -n "$diagnostic" ]] || echo "$AGENT_RESOLVE_LAST_DIAGNOSTIC" >&2
    [[ -n "$diagnostic" ]] && echo "$diagnostic" >&2
    _agent_resolve_capture_refusal "$json_output" "$AGENT_RESOLVE_LAST_DIAGNOSTIC"
    return 1
  fi

  if [[ -z "$json_output" ]] || ! agent="$(printf '%s' "$json_output" | jq -er '.agent')" 2>/dev/null; then
    diagnostic="$(printf '%s' "$json_output" | jq -r '.diagnostic // empty' 2>/dev/null || true)"
    AGENT_RESOLVE_LAST_DIAGNOSTIC="${diagnostic:-[agent-resolution] model=$model phase=$phase provider=unknown reason= certification=malformed-json certify=\"unavailable\"}"
    echo "$AGENT_RESOLVE_LAST_DIAGNOSTIC" >&2
    _agent_resolve_capture_refusal "" "$AGENT_RESOLVE_LAST_DIAGNOSTIC"
    return 1
  fi

  printf '%s\n' "$agent"
}

# Resolve planner/coder/reviewer agents with a single resolver spawn.
# Args: $1 = planner model, $2 = coder model, $3 = reviewer model
# Prints nothing. Successful role resolutions are available via
# agent_resolve_batch_agent_for_role <planner|coder|reviewer>.
agent_resolve_models_for_roles() {
  local planner_model="${1:-}"
  local coder_model="${2:-}"
  local reviewer_model="${3:-}"
  local repo_dir="${REPO_DIR:-$(pwd)}"
  local tools_dir="${TOOLS_DIR:-$(agent_wavemill_tools_dir)}"
  local resolver_tool="$tools_dir/resolve-model-agent.ts"
  local stderr_file="" json_output="" diagnostic=""
  local -a resolver_args=()
  AGENT_RESOLVE_LAST_DIAGNOSTIC=""
  AGENT_RESOLVE_LAST_BATCH_JSON='{"ok":true,"results":{}}'

  if [[ -z "$planner_model" && -z "$coder_model" && -z "$reviewer_model" ]]; then
    return 0
  fi
  if ! command -v jq >/dev/null 2>&1; then
    AGENT_RESOLVE_LAST_DIAGNOSTIC="[agent-resolution] model=batch phase=mixed provider=unknown reason=invalid-model-id certification=missing-jq certify=\"unavailable\""
    echo "$AGENT_RESOLVE_LAST_DIAGNOSTIC" >&2
    return 1
  fi
  if ! agent_model_helper_available; then
    AGENT_RESOLVE_LAST_DIAGNOSTIC="[agent-resolution] model=batch phase=mixed provider=unknown reason=invalid-model-id certification=missing-tsx certify=\"unavailable\""
    echo "$AGENT_RESOLVE_LAST_DIAGNOSTIC" >&2
    return 1
  fi

  [[ -n "$planner_model" ]] && resolver_args+=(--planner "$planner_model")
  [[ -n "$coder_model" ]] && resolver_args+=(--coder "$coder_model")
  [[ -n "$reviewer_model" ]] && resolver_args+=(--reviewer "$reviewer_model")
  resolver_args+=(--repo "$repo_dir")

  stderr_file="$(mktemp "${TMPDIR:-/tmp}/agent-resolve-batch-stderr.XXXXXX")" || {
    AGENT_RESOLVE_LAST_DIAGNOSTIC="[agent-resolution] model=batch phase=mixed provider=unknown reason=invalid-model-id certification=mktemp-failed certify=\"unavailable\""
    echo "$AGENT_RESOLVE_LAST_DIAGNOSTIC" >&2
    return 1
  }

  json_output="$(cd "$repo_dir" 2>/dev/null && agent_run_tsx_tool "$resolver_tool" "${resolver_args[@]}" 2>"$stderr_file")"
  local rc=$?
  if [[ -s "$stderr_file" ]]; then
    diagnostic="$(cat "$stderr_file")"
  fi
  rm -f "$stderr_file"

  if [[ -z "$json_output" ]] || ! printf '%s' "$json_output" | jq -e '.results | type == "object"' >/dev/null 2>&1; then
    AGENT_RESOLVE_LAST_DIAGNOSTIC="${diagnostic:-[agent-resolution] model=batch phase=mixed provider=unknown reason= certification=malformed-json certify=\"unavailable\"}"
    echo "$AGENT_RESOLVE_LAST_DIAGNOSTIC" >&2
    return 1
  fi

  AGENT_RESOLVE_LAST_BATCH_JSON="$json_output"
  if [[ "$rc" -ne 0 ]]; then
    AGENT_RESOLVE_LAST_DIAGNOSTIC="${diagnostic:-$(_agent_resolve_failed_diagnostic "batch" "mixed" "$rc")}"
    [[ -n "$diagnostic" ]] || echo "$AGENT_RESOLVE_LAST_DIAGNOSTIC" >&2
    [[ -n "$diagnostic" ]] && echo "$diagnostic" >&2
    return 1
  fi

  return 0
}

agent_resolve_batch_agent_for_role() {
  local role="$1"
  local json="${2:-$AGENT_RESOLVE_LAST_BATCH_JSON}"
  if [[ -z "$json" ]] || ! command -v jq >/dev/null 2>&1; then
    return 0
  fi
  printf '%s' "$json" | jq -er --arg role "$role" '
    .results[$role] | if .ok == true then .agent else empty end
  ' 2>/dev/null || true
}

# Resolve the underlying binary for a given agent kind.
# Provider shims run the 'claude' binary with provider env overrides.
agent_binary_for_cmd() {
  local cmd="$1"
  case "$cmd" in
    claude-deepseek) echo "claude" ;;
    claude-openrouter) echo "claude" ;;
    *) echo "$cmd" ;;
  esac
}

# ============================================================================
# MODEL VALIDATION
# ============================================================================

# HOK-3204: per-pass memo for agent_validate_model and agent_resolve_model.
# Each resolver spawn is ~3.1 s of tsx startup; the same (model, repo)
# question is asked once per review/coding-stage task per monitor pass. We
# cache the answer against a cheap fingerprint of the inputs that can
# legitimately change the answer (config files + model-registry + cert store
# mtimes), and clear the cache at the start of each pass. Within a pass the
# fingerprint is constant and we never spawn twice for the same model.
#
# Bash 3 compatible parallel arrays (two per memo).
if ! declare -p _WAVEMILL_MODEL_VALID_KEYS >/dev/null 2>&1; then
  # shellcheck disable=SC2034
  _WAVEMILL_MODEL_VALID_KEYS=()
  # shellcheck disable=SC2034
  _WAVEMILL_MODEL_VALID_VALUES=()
fi
if ! declare -p _WAVEMILL_MODEL_RESOLVE_KEYS >/dev/null 2>&1; then
  # shellcheck disable=SC2034
  _WAVEMILL_MODEL_RESOLVE_KEYS=()
  # shellcheck disable=SC2034
  _WAVEMILL_MODEL_RESOLVE_VALUES=()
fi

_agent_file_mtime() {
  local file="$1"
  [[ -e "$file" ]] || { printf '0'; return; }
  local out
  # BSD/macOS stat first (format differs from GNU).
  out="$(stat -f '%m' "$file" 2>/dev/null)"
  if [[ "$out" =~ ^[0-9]+$ ]]; then
    printf '%s' "$out"
    return
  fi
  out="$(stat -c '%Y' "$file" 2>/dev/null)"
  if [[ "$out" =~ ^[0-9]+$ ]]; then
    printf '%s' "$out"
    return
  fi
  printf '0'
}

# Cheap fingerprint of inputs that can change a model validation/resolution
# answer. Config edits and re-certifications bump the mtime; the next pass's
# fingerprint changes and the memo invalidates on lookup.
_agent_model_cache_fingerprint() {
  local repo_dir="$1"
  local tools_dir lib_dir registry_path cert_root
  tools_dir="${TOOLS_DIR:-$(agent_wavemill_tools_dir)}"
  lib_dir="${tools_dir%/tools}/shared/lib"
  registry_path="${lib_dir%/shared/lib}/shared/fixtures/model-registry.v1.json"
  cert_root="${WAVEMILL_NATIVE_CERTIFICATION_ROOT:-$HOME/.wavemill/native-agent-certifications}"
  printf '%s|%s|%s|%s' \
    "$(_agent_file_mtime "$registry_path")" \
    "$(_agent_file_mtime "$repo_dir/.wavemill-config.json")" \
    "$(_agent_file_mtime "$repo_dir/.wavemill-config.local.json")" \
    "$(_agent_file_mtime "$cert_root")"
}

_agent_model_cache_lookup() {
  local map="$1" key="$2"
  local i
  if [[ "$map" == valid ]]; then
    for ((i = 0; i < ${#_WAVEMILL_MODEL_VALID_KEYS[@]}; i++)); do
      if [[ "${_WAVEMILL_MODEL_VALID_KEYS[$i]}" == "$key" ]]; then
        printf '%s' "${_WAVEMILL_MODEL_VALID_VALUES[$i]}"
        return 0
      fi
    done
    return 1
  fi
  for ((i = 0; i < ${#_WAVEMILL_MODEL_RESOLVE_KEYS[@]}; i++)); do
    if [[ "${_WAVEMILL_MODEL_RESOLVE_KEYS[$i]}" == "$key" ]]; then
      printf '%s' "${_WAVEMILL_MODEL_RESOLVE_VALUES[$i]}"
      return 0
    fi
  done
  return 1
}

_agent_model_cache_store() {
  local map="$1" key="$2" value="$3"
  local i
  if [[ "$map" == valid ]]; then
    for ((i = 0; i < ${#_WAVEMILL_MODEL_VALID_KEYS[@]}; i++)); do
      if [[ "${_WAVEMILL_MODEL_VALID_KEYS[$i]}" == "$key" ]]; then
        _WAVEMILL_MODEL_VALID_VALUES[$i]="$value"
        return 0
      fi
    done
    _WAVEMILL_MODEL_VALID_KEYS+=("$key")
    _WAVEMILL_MODEL_VALID_VALUES+=("$value")
    return 0
  fi
  for ((i = 0; i < ${#_WAVEMILL_MODEL_RESOLVE_KEYS[@]}; i++)); do
    if [[ "${_WAVEMILL_MODEL_RESOLVE_KEYS[$i]}" == "$key" ]]; then
      _WAVEMILL_MODEL_RESOLVE_VALUES[$i]="$value"
      return 0
    fi
  done
  _WAVEMILL_MODEL_RESOLVE_KEYS+=("$key")
  _WAVEMILL_MODEL_RESOLVE_VALUES+=("$value")
}

# Testing / pass-boundary hook: clear both memos.
agent_model_cache_reset() {
  # shellcheck disable=SC2034
  _WAVEMILL_MODEL_VALID_KEYS=()
  # shellcheck disable=SC2034
  _WAVEMILL_MODEL_VALID_VALUES=()
  # shellcheck disable=SC2034
  _WAVEMILL_MODEL_RESOLVE_KEYS=()
  # shellcheck disable=SC2034
  _WAVEMILL_MODEL_RESOLVE_VALUES=()
}

# Validate a model selector token accepted by the shared resolver.
# Args: $1 = selector token, $2 = repo directory (optional)
# Returns: 0 if valid, 1 if invalid (prints error to stderr)
# Note: Uses TOOLS_DIR when set, otherwise infers paths from the repo argument.
agent_validate_model() {
  local model="$1"
  local repo_dir="${2:-$(pwd)}"

  # Convert to absolute path
  repo_dir="$(cd "$repo_dir" 2>/dev/null && pwd || echo "$repo_dir")"

  # Derive lib directory from TOOLS_DIR (TOOLS_DIR = <install>/tools,
  # LIB_DIR = <install>/shared/lib), falling back to this file's own location
  # when the adapter is sourced directly. Both point into the wavemill
  # installation, never into the repo being worked on.
  local tools_dir="${TOOLS_DIR:-$(agent_wavemill_tools_dir)}"
  local lib_dir="${tools_dir%/tools}/shared/lib"
  local validator="model-validator.ts"
  local validation_stderr

  # HOK-3204: cache hit short-circuits the ~3.1 s tsx spawn. The key includes
  # the fingerprint so a config/cert change invalidates by key mismatch; the
  # per-pass reset is for the common hot-loop case.
  local fp key cached
  fp="$(_agent_model_cache_fingerprint "$repo_dir")"
  key="${model}|${fp}"
  if cached="$(_agent_model_cache_lookup valid "$key")"; then
    return "$cached"
  fi

  if ! agent_model_helper_available; then
    echo "error: model validation requires tsx or npx -- install Node.js tooling to use model selectors" >&2
    return 1
  fi

  # Call TypeScript validator (cd to lib_dir first for imports to work)
  # Exits 0 if valid, 1 if invalid with error message
  validation_stderr="$(mktemp "${TMPDIR:-/tmp}/model-validator-stderr.XXXXXX")" || return 1
  if (cd "$lib_dir" && agent_run_tsx_tool "$validator" --selector-token "$model" "$repo_dir" > /dev/null 2>"$validation_stderr"); then
    if grep -Eqi 'tsx: not available|tsx not found|npx: tsx not found' "$validation_stderr"; then
      cat "$validation_stderr" >&2
      rm -f "$validation_stderr"
      # Do not cache this failure: it reflects a missing tooling layer, not a
      # model-level truth, and will go away as soon as tsx is installed.
      return 1
    fi
    rm -f "$validation_stderr"
    _agent_model_cache_store valid "$key" 0
    return 0
  else
    cat "$validation_stderr" >&2
    rm -f "$validation_stderr"
    _agent_model_cache_store valid "$key" 1
    return 1
  fi
}

agent_resolve_model() {
  local role="$1"
  local model="$2"
  local repo_dir="${3:-$(pwd)}"
  local resolved_model=""

  repo_dir="$(cd "$repo_dir" 2>/dev/null && pwd || echo "$repo_dir")"

  local tools_dir="${TOOLS_DIR:-$(agent_wavemill_tools_dir)}"
  local lib_dir="${tools_dir%/tools}/shared/lib"
  local validator="model-validator.ts"

  # HOK-3204: cache hit short-circuits the tsx spawn. The stored entry is
  # "<rc>\t<resolved_model>" so we can round-trip both success and failure.
  local fp key cached entry_rc entry_val
  fp="$(_agent_model_cache_fingerprint "$repo_dir")"
  key="${role}|${model}|${fp}"
  if cached="$(_agent_model_cache_lookup resolve "$key")"; then
    entry_rc="${cached%%$'\t'*}"
    entry_val="${cached#*$'\t'}"
    if [[ "$entry_rc" == "0" ]]; then
      printf '%s\n' "$entry_val"
      return 0
    fi
    return 1
  fi

  if ! agent_model_helper_available; then
    echo "error: model resolution requires tsx or npx -- install Node.js tooling to use model selectors" >&2
    return 1
  fi

  if resolved_model="$(cd "$lib_dir" 2>/dev/null && agent_run_tsx_tool "$validator" --resolve-selector-token "$model" --role "$role" "$repo_dir" 2>/dev/null)"; then
    _agent_model_cache_store resolve "$key" "0"$'\t'"$resolved_model"
    printf '%s\n' "$resolved_model"
    return 0
  fi

  _agent_model_cache_store resolve "$key" "1"$'\t'""
  return 1
}

agent_model_looks_like_depth_tag() {
  local model="$1"
  case "$model" in
    light|medium|deep|standard|fast)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

agent_default_model_for_cmd() {
  local agent_cmd="$1"
  case "$agent_cmd" in
    codex) echo "" ;;
    claude) echo "claude-sonnet-5" ;;
    claude-deepseek) echo "deepseek-v4-flash" ;;
    claude-openrouter) echo "" ;;
    *) echo "" ;;
  esac
}

agent_openrouter_direct_disabled_message() {
  echo "Error: direct OpenRouter agents are temporarily disabled; they currently route through Claude Code." >&2
}

agent_hooks_dir() {
  local script_dir
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  echo "${script_dir%/lib}/hooks"
}

# Wavemill's own tools/ directory, resolved from this file's location.
#
# This is deliberately NOT derived from the target repo or from TOOLS_DIR.
# Mill runs against consumer repos that have no tools/ of their own, and
# wavemill-mill.sh historically defaulted TOOLS_DIR to "$REPO_DIR/tools",
# so both sources point at a directory that does not exist once wavemill
# drives any repo other than itself.
agent_wavemill_tools_dir() {
  local script_dir
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  echo "${script_dir%/shared/lib}/tools"
}

# Absolute path to the native launcher for a phase.
#
# Native launchers import ../shared/lib/native-agent/*, so a copy placed
# inside a consumer repo cannot resolve its own imports. The installation
# copy is the only one that can ever run — resolve it, never $repo_dir.
agent_native_launcher_path() {
  local phase="$1"
  local tools_dir
  tools_dir="$(agent_wavemill_tools_dir)"
  case "$phase" in
    planning) echo "$tools_dir/launch-native-planning.ts" ;;
    coding)   echo "$tools_dir/launch-native-coding.ts" ;;
    review)   echo "$tools_dir/launch-native-review.ts" ;;
    *)
      echo "agent_native_launcher_path: unknown phase '$phase'" >&2
      return 1
      ;;
  esac
}

# Write the launcher script for a native phase. One copy serves the autonomous
# and interactive launch paths; only the phase's own exports and launcher
# arguments differ. A prompt file makes a coding launch prompt-driven (post-PR
# remediation, HOK-3272): the native runtime runs that instruction instead of
# rebuilding the coding packet.
# Usage: agent_write_native_launcher <launcher> <phase> <session> <issue> <linear_issue>
#          <dashboard_pid> <model> <repo_dir> <worktree_dir> <feature_slug> [prompt_file]
# Returns 1, writing nothing, for a phase without a native launcher.
agent_write_native_launcher() {
  local launcher="$1" phase="$2" session="$3" issue="$4" linear_issue="$5" dashboard_pid="$6"
  local model="$7" repo_dir="$8" worktree_dir="$9" feature_slug="${10}" prompt_file="${11:-}"
  local native_launcher phase_exports="" phase_args=""
  native_launcher="$(agent_native_launcher_path "$phase" 2>/dev/null)" || return 1
  case "$phase" in
    planning)
      phase_exports="export WAVEMILL_PLAN_DEPTH='${WAVEMILL_PLAN_DEPTH:-}'"$'\n'"export WAVEMILL_OPERATING_MODE='${WAVEMILL_OPERATING_MODE:-}'"
      phase_args=" --linear-issue '$linear_issue'"
      ;;
    coding)
      phase_exports="export WAVEMILL_CODE_DEPTH='${WAVEMILL_CODE_DEPTH:-}'"$'\n'"export WAVEMILL_OPERATING_MODE='${WAVEMILL_OPERATING_MODE:-}'"
      [[ -n "$prompt_file" ]] && phase_args=" --prompt-file '$prompt_file'"
      ;;
    review)
      phase_exports="export WAVEMILL_REVIEW_DEPTH='${WAVEMILL_REVIEW_DEPTH:-}'"$'\n'"export WAVEMILL_OPERATING_MODE='${WAVEMILL_OPERATING_MODE:-}'"
      [[ -n "$prompt_file" ]] && phase_args=" --prompt-file '$prompt_file'"
      ;;
  esac
  cat > "$launcher" <<LAUNCHEOF
#!/bin/bash
set -euo pipefail
export WAVEMILL_SESSION='$session'
export WAVEMILL_ISSUE='$issue'
export WAVEMILL_LINEAR_ISSUE='$linear_issue'
export WAVEMILL_DASHBOARD_PID='$dashboard_pid'
export WAVEMILL_PHASE='$phase'
export WAVEMILL_RESOLVED_MODEL='$model'
export WAVEMILL_MILLED_REPO_DIR='$repo_dir'
export WAVEMILL_WT_DIR='$worktree_dir'
export WAVEMILL_SESSION_KIND='${WAVEMILL_SESSION_KIND:-}'
${phase_exports}
export WAVEMILL_BRANCH='${WAVEMILL_BRANCH:-}'
export WAVEMILL_BASE_BRANCH='${WAVEMILL_BASE_BRANCH:-}'
export WAVEMILL_TITLE='${WAVEMILL_TITLE:-}'
if [[ -n '$issue' ]]; then
  printf '%s\n' "working" > "/tmp/${session}-${issue}-status.txt"
fi
set +e
npx tsx '$native_launcher' --session '$session' --issue '$issue'${phase_args} --slug '$feature_slug' --wt-dir '$worktree_dir' --repo-dir '$repo_dir'
native_rc=\$?
set -e
if [[ -n "\${STATUS_LOG_FILE:-}" ]]; then
  printf '%s\n' "[wavemill] native $phase exit code native=\${native_rc} issue='$issue'" >> "\$STATUS_LOG_FILE" 2>/dev/null || true
fi
echo "[wavemill] Agent exited (native=\${native_rc})"
exit "\$native_rc"
LAUNCHEOF
}

agent_runtime_resource_selection_enabled() {
  local repo_dir="$1"
  local surface="$2"

  # Runtime resource selection is disabled by default in config.ts. Keep the
  # shell path aligned so baseline prompt rendering does not depend on npx/tsx.
  # Reads through wavemill_load_config so .wavemill-config.local.json overrides
  # take effect.
  if ! declare -F wavemill_load_config >/dev/null 2>&1; then
    return 1
  fi

  if command -v jq >/dev/null 2>&1; then
    wavemill_load_config "$repo_dir" | jq -e --arg surface "$surface" '
      (.resources.runtimeSelection.enabled == true)
      and (.resources.runtimeSelection.surfaces[$surface].enabled != false)
    ' >/dev/null 2>&1
    return $?
  fi

  # If jq is unavailable, preserve the previous behavior and let the resolver
  # make the policy decision.
  return 0
}

# HOK-3204: Probe `node --import tsx` once per (process, CWD) and cache the
# result. `node --import tsx` performs ESM package resolution from the current
# working directory, so the probe's answer is CWD-sensitive — a positive
# probe from the wavemill install dir does not imply success from a consumer
# repo that lacks a local `tsx` dependency. The cache is a (pwd → 0|1) map;
# in practice there are 2–3 unique CWDs across a monitor pass (lib_dir,
# repo_dir, worktree dirs). WAVEMILL_SKIP_FAST_STRIP=1 forces the npx tsx
# fallback (used by tests that intercept via a shell function named `npx`).
if ! declare -p _WAVEMILL_TSX_PROBE_KEYS >/dev/null 2>&1; then
  # shellcheck disable=SC2034
  _WAVEMILL_TSX_PROBE_KEYS=()
  # shellcheck disable=SC2034
  _WAVEMILL_TSX_PROBE_VALUES=()
fi

# Returns 0 when `node --import tsx` works from the current CWD; 1 otherwise.
# Caches the answer keyed by PWD so a second call from the same CWD is free.
_agent_tsx_probe() {
  if [[ "${WAVEMILL_SKIP_FAST_STRIP:-0}" == "1" ]]; then
    return 1
  fi
  local cwd="$PWD"
  local i
  for ((i = 0; i < ${#_WAVEMILL_TSX_PROBE_KEYS[@]}; i++)); do
    if [[ "${_WAVEMILL_TSX_PROBE_KEYS[$i]}" == "$cwd" ]]; then
      [[ "${_WAVEMILL_TSX_PROBE_VALUES[$i]}" == "1" ]]
      return $?
    fi
  done
  local result=0
  if node --import tsx -e "" >/dev/null 2>&1; then
    result=1
  fi
  _WAVEMILL_TSX_PROBE_KEYS+=("$cwd")
  _WAVEMILL_TSX_PROBE_VALUES+=("$result")
  # Mirror the strip-type probe's semantics: a single process-wide hint that
  # at least one CWD has `node --import tsx` available. Consumers reading
  # WAVEMILL_NODE_IMPORT_TSX_SUPPORTED get a positive signal once any CWD has
  # proven it works, which matches how WAVEMILL_NODE_STRIP_SUPPORTED behaves.
  if [[ "$result" == "1" ]]; then
    WAVEMILL_NODE_IMPORT_TSX_SUPPORTED=1
    export WAVEMILL_NODE_IMPORT_TSX_SUPPORTED
    return 0
  fi
  return 1
}

agent_run_tsx_tool() {
  local tool="$1"
  shift

  if _agent_tsx_probe; then
    node --import tsx "$tool" "$@"
  elif command -v tsx >/dev/null 2>&1; then
    tsx "$tool" "$@"
  else
    npx tsx "$tool" "$@"
  fi
}

agent_model_helper_available() {
  # HOK-3204: reuse the cached probe instead of spawning `node --import tsx`
  # on every hot-path call. The probe is CWD-keyed, so a repeat call from the
  # same lib/repo dir is O(1).
  if _agent_tsx_probe; then
    return 0
  fi
  if command -v tsx >/dev/null 2>&1; then
    tsx --version >/dev/null 2>&1
    return $?
  fi
  if command -v npx >/dev/null 2>&1; then
    npx tsx --version >/dev/null 2>&1
    return $?
  fi
  return 1
}

agent_native_planning_eligible() {
  local repo_dir="${1:-${REPO_DIR:-$(pwd)}}"
  local phase="${2:-${WAVEMILL_PHASE:-planning}}"
  local model=""

  [[ "$phase" == "planning" ]] || return 1
  agent_model_helper_available || return 1

  model="$(cd "$repo_dir" 2>/dev/null && agent_run_tsx_tool "tools/check-native-eligibility.ts" "$repo_dir" "$phase" 2>/dev/null)" || return 1
  [[ -n "$model" ]] || return 1

  AGENT_NATIVE_PLANNING_MODEL="$model"
  return 0
}

agent_is_native_cmd() {
  case "${1:-}" in
    native-openai|native-openrouter)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

agent_role_from_phase() {
  case "${1:-}" in
    planning)
      printf '%s\n' "planner"
      ;;
    coding)
      printf '%s\n' "coder"
      ;;
    review)
      printf '%s\n' "reviewer"
      ;;
    *)
      return 1
      ;;
  esac
}

agent_normalize_phase_token() {
  case "${1:-}" in
    planning|planner|plan)
      printf '%s\n' "planning"
      ;;
    coding|coder|implementation)
      printf '%s\n' "coding"
      ;;
    review|reviewer|reviewing)
      printf '%s\n' "review"
      ;;
    *planning-prompt*|*planning_prompt*)
      printf '%s\n' "planning"
      ;;
    *coding-prompt*|*coding_prompt*)
      printf '%s\n' "coding"
      ;;
    *review-prompt*|*review_prompt*)
      printf '%s\n' "review"
      ;;
    *)
      return 1
      ;;
  esac
}

agent_normalize_launch_phase() {
  local token phase
  for token in "$@"; do
    [[ -n "${token:-}" ]] || continue
    if phase="$(agent_normalize_phase_token "$token" 2>/dev/null)"; then
      printf '%s\n' "$phase"
      return 0
    fi
  done
  return 1
}

AGENT_NATIVE_LAUNCH_LAST_JSON=""
AGENT_NATIVE_LAUNCH_LAST_REASON=""

agent_native_launch_probe() {
  local cmd="$1"
  local phase="$2"
  local model="$3"
  local repo_dir="${4:-${REPO_DIR:-$(pwd)}}"
  local tool="${TOOLS_DIR:-$(agent_wavemill_tools_dir)}/check-native-agent-launch.ts"
  local output=""

  AGENT_NATIVE_LAUNCH_LAST_JSON=""
  AGENT_NATIVE_LAUNCH_LAST_REASON=""

  if ! agent_is_native_cmd "$cmd"; then
    AGENT_NATIVE_LAUNCH_LAST_REASON="error: non-native agent '$cmd' passed to native launch probe"
    echo "$AGENT_NATIVE_LAUNCH_LAST_REASON" >&2
    return 1
  fi

  if [[ ! -f "$tool" ]]; then
    AGENT_NATIVE_LAUNCH_LAST_REASON="error: native launch probe is unavailable ($tool)"
    echo "$AGENT_NATIVE_LAUNCH_LAST_REASON" >&2
    return 1
  fi

  if ! output="$(cd "$repo_dir" 2>/dev/null && agent_run_tsx_tool "$tool" --repo-dir "$repo_dir" --phase "$phase" --agent "$cmd" --model "$model" 2>/dev/null)"; then
    AGENT_NATIVE_LAUNCH_LAST_REASON="error: native launch probe failed for $cmd/$phase/$model"
    if [[ -n "$output" ]]; then
      AGENT_NATIVE_LAUNCH_LAST_JSON="$output"
      if command -v jq >/dev/null 2>&1 && printf '%s' "$output" | jq -e '.ok == false' >/dev/null 2>&1; then
        AGENT_NATIVE_LAUNCH_LAST_REASON="$(printf '%s' "$output" | jq -r '.reason // "native launch probe rejected the route"' 2>/dev/null)"
      else
        AGENT_NATIVE_LAUNCH_LAST_REASON="$output"
      fi
    fi
    echo "$AGENT_NATIVE_LAUNCH_LAST_REASON" >&2
    return 1
  fi

  if ! command -v jq >/dev/null 2>&1; then
    AGENT_NATIVE_LAUNCH_LAST_REASON="error: jq is required to validate native launch probes"
    echo "$AGENT_NATIVE_LAUNCH_LAST_REASON" >&2
    return 1
  fi

  AGENT_NATIVE_LAUNCH_LAST_JSON="$output"
  if [[ "$(printf '%s' "$output" | jq -r '.ok // "false"' 2>/dev/null)" != "true" ]]; then
    AGENT_NATIVE_LAUNCH_LAST_REASON="$(printf '%s' "$output" | jq -r '.reason // "native launch probe rejected the route"' 2>/dev/null)"
    echo "$AGENT_NATIVE_LAUNCH_LAST_REASON" >&2
    return 1
  fi

  return 0
}

agent_native_launch_preflight() {
  local route_id="$1"
  local cmd="$2"
  local phase="$3"
  local model="${4:-}"
  local repo_dir="${5:-${REPO_DIR:-$(pwd)}}"
  local provider="unknown"

  agent_is_native_cmd "$cmd" || return 0
  case "$cmd" in
    native-openai) provider="openai" ;;
    native-openrouter) provider="openrouter" ;;
  esac
  [[ -n "$route_id" ]] || route_id="$cmd/${phase:-unknown}/${model:-unknown}"

  if [[ -z "$phase" ]]; then
    echo "Error: native launch preflight failed: route=$route_id stage=(empty) agent=$cmd provider=$provider model=${model:-'(empty)'} reason=unsupported-native-stage" >&2
    return 1
  fi
  if [[ -z "$model" ]]; then
    echo "Error: native launch preflight failed: route=$route_id stage=$phase agent=$cmd provider=$provider model=(empty) reason=missing-model" >&2
    return 1
  fi

  if agent_validate_phase_launch "$cmd" "$phase" "$model" "$repo_dir"; then
    return 0
  fi

  local reason="${AGENT_NATIVE_LAUNCH_LAST_REASON:-native launch probe rejected the route}"
  local json="${AGENT_NATIVE_LAUNCH_LAST_JSON:-}"
  local code="" surface="" remediation="" alias="" provider_id=""
  if [[ -n "$json" ]] && command -v jq >/dev/null 2>&1 && printf '%s' "$json" | jq -e '.ok == false' >/dev/null 2>&1; then
    code="$(printf '%s' "$json" | jq -r '.code // empty' 2>/dev/null || true)"
    surface="$(printf '%s' "$json" | jq -r '.surface // empty' 2>/dev/null || true)"
    remediation="$(printf '%s' "$json" | jq -r '.remediation // empty' 2>/dev/null || true)"
    alias="$(printf '%s' "$json" | jq -r '.wavemillAlias // empty' 2>/dev/null || true)"
    provider_id="$(printf '%s' "$json" | jq -r '.openrouterId // empty' 2>/dev/null || true)"
  fi

  local message="Error: native launch preflight failed: route=$route_id stage=$phase agent=$cmd provider=$provider model=$model"
  [[ -n "$alias" ]] && message+=" alias=$alias"
  [[ -n "$provider_id" ]] && message+=" providerId=$provider_id"
  [[ -n "$code" ]] && message+=" code=$code"
  [[ -n "$surface" ]] && message+=" surface=$surface"
  message+=" reason=$reason"
  [[ -n "$remediation" ]] && message+=" remediation=\"$remediation\""
  echo "$message" >&2
  return 1
}

agent_validate_phase_launch() {
  local cmd="$1"
  local phase="$2"
  local model="${3:-}"
  local repo_dir="${4:-${REPO_DIR:-$(pwd)}}"

  if agent_is_native_cmd "$cmd"; then
    agent_native_launch_probe "$cmd" "$phase" "$model" "$repo_dir"
    return $?
  fi

  agent_validate "$cmd"
}


agent_model_is_deepseek() {
  local model="${1:-}"
  [[ "$model" == deepseek-* ]]
}

agent_model_is_openrouter() {
  local model="${1:-}"
  case "$model" in
    qwen-*|kimi-*|llama-*|mistral-*|devstral-*|grok-*|gemini-2.5-*|gemini-2.0-*|mimo-*)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

# Validate that a model can be launched for a given phase using registry-backed
# preflight resolution. This handles retired models with successors and rejects
# retired models without successors before pane/process creation.
# Args: $1 = model ID, $2 = phase, $3 = repo_dir (optional)
# Output: resolved model on stdout if ok, error message on stderr if rejected
AGENT_MODEL_PREFLIGHT_LAST_JSON=""

agent_model_launch_preflight() {
  local model="${1:-}"
  local phase="${2:-}"
  local repo_dir="${3:-${REPO_DIR:-$(pwd)}}"
  local tool="${TOOLS_DIR:-$(agent_wavemill_tools_dir)}/resolve-model-agent.ts"
  local output=""

  AGENT_MODEL_PREFLIGHT_LAST_JSON=""

  if [[ -z "$model" ]] || [[ -z "$phase" ]]; then
    echo "Error: agent_model_launch_preflight requires model and phase" >&2
    return 1
  fi

  if [[ ! -f "$tool" ]]; then
    echo "Error: launch preflight tool not found at $tool" >&2
    return 1
  fi

  if ! command -v jq >/dev/null 2>&1; then
    echo "Error: jq is required for model launch preflight" >&2
    return 1
  fi

  output="$(cd "$repo_dir" 2>/dev/null && agent_run_tsx_tool "$tool" --model "$model" --phase "$phase" --repo "$repo_dir" --preflight --json 2>/dev/null)" || {
    if [[ -n "$output" ]]; then
      AGENT_MODEL_PREFLIGHT_LAST_JSON="$output"
      local detail
      detail="$(printf '%s' "$output" | jq -r '.diagnostic // .reason // "unknown error"' 2>/dev/null)"
      echo "Error: model launch preflight failed for $model/$phase: $detail" >&2
    else
      echo "Error: model launch preflight tool failed for $model/$phase" >&2
    fi
    return 1
  }

  AGENT_MODEL_PREFLIGHT_LAST_JSON="$output"

  if ! printf '%s' "$output" | jq -e '.ok == true' >/dev/null 2>&1; then
    local detail
    detail="$(printf '%s' "$output" | jq -r '.diagnostic // .reason // "model not launchable"' 2>/dev/null)"
    echo "Error: model launch preflight rejected $model for $phase: $detail" >&2
    return 1
  fi

  # Return the resolved model
  printf '%s' "$output" | jq -r '.resolvedModel // .requestedModel' 2>/dev/null
}

agent_json_get() {
  local json_input="$1"
  local field="$2"

  JSON_INPUT="$json_input" node -e '
    const data = JSON.parse(process.env.JSON_INPUT || "{}");
    const path = process.argv[1].split(".");
    let current = data;
    for (const part of path) {
      current = current?.[part];
    }
    if (Array.isArray(current)) {
      process.stdout.write(current.join(","));
    } else if (current === undefined || current === null) {
      process.stdout.write("");
    } else {
      process.stdout.write(String(current));
    }
  ' "$field"
}

agent_deepseek_config() {
  local repo_dir="${1:-${REPO_DIR:-$(pwd)}}"
  local tools_dir="${TOOLS_DIR:-$(agent_wavemill_tools_dir)}"
  local lib_dir="${tools_dir%/tools}/shared/lib"

  (
    cd "$lib_dir" &&
    agent_run_tsx_tool "deepseek-provider.ts" config-json "$repo_dir"
  )
}

agent_openrouter_config() {
  local repo_dir="${1:-${REPO_DIR:-$(pwd)}}"
  local tools_dir="${TOOLS_DIR:-$(agent_wavemill_tools_dir)}"
  local lib_dir="${tools_dir%/tools}/shared/lib"

  (
    cd "$lib_dir" &&
    agent_run_tsx_tool "openrouter-provider.ts" config-json "$repo_dir"
  )
}

# HOTFIX(HOK-3464): delete when HOK-3463 lands (the mill opens the PR, so
# review agents no longer need GitHub credentials).
#
# DeepSeek launches redirect HOME/XDG_CONFIG_HOME into a per-run provider
# directory. `gh` then finds no hosts file and cannot reach the macOS keychain
# (it falls back to a stale plaintext token), so a DeepSeek review agent cannot
# open its PR (HOK-3424). This prints launcher lines that put a `gh` wrapper on
# PATH which runs the real `gh` with the operator's HOME and gh config dir.
# Only `gh` sees the real HOME; the agent stays isolated and no token is copied.
#
# The lines must run BEFORE the launcher redirects HOME. $1 is the provider
# state root; the wrapper is written to $1/bin.
agent_deepseek_gh_wrapper_snippet() {
  local provider_root="$1"
  # No provider root, no wrapper: never write to "/bin".
  [[ -n "$provider_root" ]] || return 0
  cat <<SNIPPET
# HOTFIX(HOK-3464): keep the operator's gh login under the isolated HOME (delete with HOK-3463).
wm_gh_real="\$(command -v gh 2>/dev/null || true)"
if [[ -n "\$wm_gh_real" ]]; then
  wm_gh_wrapper_dir='${provider_root}/bin'
  mkdir -p "\$wm_gh_wrapper_dir"
  printf '#!/bin/bash\nexport HOME=%q\nexport GH_CONFIG_DIR=%q\nexec %q "\$@"\n' \\
    "\$HOME" "\${GH_CONFIG_DIR:-\${XDG_CONFIG_HOME:-\$HOME/.config}/gh}" "\$wm_gh_real" \\
    > "\$wm_gh_wrapper_dir/gh"
  chmod 700 "\$wm_gh_wrapper_dir/gh"
  export PATH="\$wm_gh_wrapper_dir:\$PATH"
fi
SNIPPET
}

# DeepSeek launches run Claude Code under a fresh per-run HOME. A fresh HOME
# has no first-run record, so Claude Code opens its theme, API-key, security
# and folder-trust screens and waits for a person; the agent never starts and
# the stage burns its whole retry budget on the same screen (HOK-3467/3469/3470,
# 2026-11-10). This prints launcher lines that record, in that HOME, what the
# mill already grants every other Claude launch: onboarding done, the launch
# key accepted, the worktree trusted (as `pretrust_directory` does for the
# operator's HOME) and the bypass-permissions notice acknowledged (the launch
# already passes --dangerously-skip-permissions).
#
# The lines must run AFTER the launcher redirects HOME and exports
# ANTHROPIC_API_KEY. They never fail the launch: an unseeded HOME is caught by
# the `claude_first_run_*` blocking-prompt signatures in task-progress.ts.
agent_claude_ensure_start_preconditions() {
  local config="$HOME/.claude.json" root tmp
  root="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
  root="${root%/.git}"
  command -v jq >/dev/null 2>&1 || return 0
  mkdir -p "$HOME/.claude" 2>/dev/null || true
  [[ -s "$config" ]] || printf '{}\n' > "$config" 2>/dev/null || true
  tmp="$config.wm-precondition"
  if jq --arg cwd "$PWD" --arg root "$root" '
      .hasCompletedOnboarding = true
      | reduce ([$cwd, $root] | map(select(length > 0)) | unique)[] as $p
          (.; .projects[$p] = ((.projects[$p] // {}) + {hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true}))
    ' "$config" > "$tmp" 2>/dev/null; then mv "$tmp" "$config"; chmod 600 "$config" 2>/dev/null || true; else rm -f "$tmp"; fi
}

agent_claude_start_precondition_snippet() {
  cat <<'SNIPPET'
root="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
root="${root%/.git}"
if command -v jq >/dev/null 2>&1; then
  config="$HOME/.claude.json"
  mkdir -p "$HOME/.claude" 2>/dev/null || true
  [[ -s "$config" ]] || printf '{}\n' > "$config" 2>/dev/null || true
  tmp="$config.wm-precondition"
  if jq --arg cwd "$PWD" --arg root "$root" '.hasCompletedOnboarding = true | reduce ([$cwd,$root] | map(select(length > 0)) | unique)[] as $p (.; .projects[$p] = ((.projects[$p] // {}) + {hasTrustDialogAccepted:true,hasCompletedProjectOnboarding:true}))' "$config" > "$tmp" 2>/dev/null; then mv "$tmp" "$config"; chmod 600 "$config" 2>/dev/null || true; else rm -f "$tmp"; fi
fi
SNIPPET
}

agent_codex_start_precondition_flags() {
  local flags='--dangerously-bypass-approvals-and-sandbox'
  local root="$PWD"
  root="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
  root="${root%/.git}"
  flags="$flags -c 'projects.\"$PWD\".trust_level=\"trusted\"'"
  [[ -z "$root" || "$root" == "$PWD" ]] || flags="$flags -c 'projects.\"$root\".trust_level=\"trusted\"'"
  if agent_codex_supports_no_daemon; then flags="$flags --no-daemon"; fi
  printf '%s' "$flags"
}

agent_claude_isolated_home_seed_snippet() {
  cat <<'SNIPPET'
# Seed Claude Code's first-run state in the isolated HOME.
if command -v jq >/dev/null 2>&1; then
  wm_claude_json="$HOME/.claude.json"
  wm_claude_settings="$HOME/.claude/settings.json"
  wm_trust_root="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
  wm_trust_root="${wm_trust_root%/.git}"
  wm_key_tail="${ANTHROPIC_API_KEY:-}"
  if (( ${#wm_key_tail} > 20 )); then wm_key_tail="${wm_key_tail: -20}"; fi
  mkdir -p "$HOME/.claude" 2>/dev/null || true
  [[ -s "$wm_claude_json" ]] || printf '{}\n' > "$wm_claude_json" 2>/dev/null || true
  [[ -s "$wm_claude_settings" ]] || printf '{}\n' > "$wm_claude_settings" 2>/dev/null || true
  if jq --arg cwd "$PWD" --arg root "$wm_trust_root" --arg key "$wm_key_tail" '
      .hasCompletedOnboarding = true
      | reduce ([$cwd, $root] | map(select(length > 0)) | unique)[] as $p
          (.; .projects[$p] = ((.projects[$p] // {}) + {hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true}))
      | if $key == "" then . else
          .customApiKeyResponses.approved = (((.customApiKeyResponses.approved // []) + [$key]) | unique)
          | .customApiKeyResponses.rejected = ((.customApiKeyResponses.rejected // []) - [$key])
        end
      
    ' "$wm_claude_json" > "$wm_claude_json.wm-seed" 2>/dev/null; then
    mv "$wm_claude_json.wm-seed" "$wm_claude_json" 2>/dev/null || true
    chmod 600 "$wm_claude_json" 2>/dev/null || true
  else
    rm -f "$wm_claude_json.wm-seed"
  fi
  if jq '.skipDangerousModePermissionPrompt = true | .theme //= "dark"' \
      "$wm_claude_settings" > "$wm_claude_settings.wm-seed" 2>/dev/null; then
    mv "$wm_claude_settings.wm-seed" "$wm_claude_settings" 2>/dev/null || true
  else
    rm -f "$wm_claude_settings.wm-seed"
  fi
fi
SNIPPET
}

agent_deepseek_state_dir() {
  local repo_dir="$1"
  local session="$2"
  local issue="$3"
  local run_key=""

  if [[ -n "${WAVEMILL_RUN_DIR:-}" ]]; then
    printf '%s\n' "${WAVEMILL_RUN_DIR%/}/providers/deepseek"
    return 0
  fi

  run_key="${issue:-$session}"
  if [[ -z "$run_key" ]]; then
    run_key="standalone"
  fi

  run_key="${run_key//\//-}"
  printf '%s\n' "$repo_dir/.wavemill/runs/$run_key/providers/deepseek"
}

agent_validate_deepseek_launch() {
  local model="$1"
  local repo_dir="${2:-${REPO_DIR:-$(pwd)}}"
  local provider_json api_key_env enabled has_api_key

  agent_model_is_deepseek "$model" || return 0

  provider_json="$(agent_deepseek_config "$repo_dir")" || {
    echo "Error: failed to load DeepSeek provider config" >&2
    return 1
  }
  enabled="$(agent_json_get "$provider_json" enabled)"
  api_key_env="$(agent_json_get "$provider_json" apiKeyEnv)"
  has_api_key="$(agent_json_get "$provider_json" hasApiKey)"

  if [[ "$enabled" != "true" ]]; then
    echo "Error: DeepSeek model '$model' requires providers.deepseek.enabled=true" >&2
    return 1
  fi

  if [[ "$has_api_key" != "true" ]]; then
    echo "Error: DeepSeek model '$model' requires ${api_key_env:-DEEPSEEK_API_KEY} to be set" >&2
    return 1
  fi

  return 0
}

agent_resolve_dashboard_pid() {
  local session="${1:-}"

  if [[ -n "${WAVEMILL_DASHBOARD_PID:-}" ]]; then
    printf '%s\n' "$WAVEMILL_DASHBOARD_PID"
    return 0
  fi

  [[ -n "$session" ]] || return 0
  { tmux show-environment -t "$session" WAVEMILL_DASHBOARD_PID 2>/dev/null || true; } \
    | sed -n 's/^WAVEMILL_DASHBOARD_PID=//p' \
    | head -1
}

agent_write_initial_status() {
  local session="$1"
  local issue="$2"
  [[ -n "$session" && -n "$issue" ]] || return 0
  printf '%s\n' "working" > "/tmp/${session}-${issue}-status.txt"
}

agent_supersede_terminal_hook() {
  local session="$1" issue="$2" feature_dir="${3:-}"
  local hooks_dir
  [[ -n "$session" && -n "$issue" ]] || return 0
  hooks_dir="$(agent_hooks_dir)"
  [[ -f "$hooks_dir/wavemill-hook-protocol.sh" ]] || return 0
  # shellcheck source=/dev/null
  source "$hooks_dir/wavemill-hook-protocol.sh" 2>/dev/null || return 0
  declare -F wavemill_hook_supersede >/dev/null 2>&1 || return 0
  WAVEMILL_SESSION="$session" WAVEMILL_ISSUE="$issue" \
    wavemill_hook_supersede "$session" "$issue" "replacement_process_started" || true
}

# ============================================================================
# AGENT VALIDATION
# ============================================================================

# Check that the agent CLI binary is available on PATH.
# Args: $1 = agent command name (e.g. "claude", "codex", "claude-deepseek")
# Returns: 0 if found, 1 if not
agent_validate() {
  local cmd="$1"
  local binary
  case "$cmd" in
    claude-openrouter)
      agent_openrouter_direct_disabled_message
      return 1
      ;;
    native-openai|native-openrouter)
      return 0
      ;;
  esac
  binary="$(agent_binary_for_cmd "$cmd")"
  command -v "$binary" >/dev/null 2>&1
}

# Internal: validate DEEPSEEK_API_KEY (or configured apiKeyEnv) for claude-deepseek.
# Args: $1 = repo_dir
# Returns: 0 if key present, 1 if missing
_agent_check_deepseek_api_key() {
  local repo_dir="${1:-$(pwd)}"
  local provider_json api_key_env key_value

  provider_json="$(agent_deepseek_config "$repo_dir" 2>/dev/null)" || {
    # Fallback: read DEEPSEEK_API_KEY directly
    if [[ -z "${DEEPSEEK_API_KEY:-}" ]]; then
      echo "Error: DEEPSEEK_API_KEY is not set. Set it before launching a claude-deepseek agent." >&2
      return 1
    fi
    return 0
  }

  api_key_env="$(agent_json_get "$provider_json" apiKeyEnv)"
  api_key_env="${api_key_env:-DEEPSEEK_API_KEY}"

  # Use nameref-safe indirect expansion
  key_value="${!api_key_env:-}"
  if [[ -z "$key_value" ]]; then
    echo "Error: ${api_key_env} is not set. Set it before launching a claude-deepseek agent." >&2
    return 1
  fi
  return 0
}

# Check if agent is authenticated and ready to use.
# Args: $1 = agent command name (e.g. "claude", "codex", "claude-deepseek")
# Returns: 0 if authenticated, 1 if not authenticated
# Output: Error message to stderr if not authenticated
# Note: Results are cached per-process to avoid redundant checks.
# Bash 3.2 lacks associative arrays, so keep a flat-string fallback.
if declare -A _AGENT_AUTH_CACHE 2>/dev/null; then
  _AGENT_AUTH_CACHE_ASSOC=1
  _AGENT_AUTH_CACHE_FLAT=""
else
  _AGENT_AUTH_CACHE_ASSOC=0
  _AGENT_AUTH_CACHE_FLAT=""
fi

agent_auth_cache_get() {
  local key="$1"
  local cached_key cached_value

  if [[ "${_AGENT_AUTH_CACHE_ASSOC:-0}" == "1" ]]; then
    if [[ -n "${_AGENT_AUTH_CACHE[$key]+set}" ]]; then
      printf '%s\n' "${_AGENT_AUTH_CACHE[$key]}"
      return 0
    fi
    return 1
  fi

  while IFS=$'\t' read -r cached_key cached_value; do
    [[ "$cached_key" == "$key" ]] || continue
    printf '%s\n' "$cached_value"
    return 0
  done <<<"${_AGENT_AUTH_CACHE_FLAT:-}"

  return 1
}

agent_auth_cache_set() {
  local key="$1" value="$2"
  local cached_key cached_value found=0 updated=""

  if [[ "${_AGENT_AUTH_CACHE_ASSOC:-0}" == "1" ]]; then
    _AGENT_AUTH_CACHE["$key"]="$value"
    return 0
  fi

  while IFS=$'\t' read -r cached_key cached_value; do
    [[ -n "$cached_key" ]] || continue
    if [[ "$cached_key" == "$key" ]]; then
      updated+="${key}"$'\t'"${value}"$'\n'
      found=1
    else
      updated+="${cached_key}"$'\t'"${cached_value}"$'\n'
    fi
  done <<<"${_AGENT_AUTH_CACHE_FLAT:-}"

  if [[ "$found" -eq 0 ]]; then
    updated+="${key}"$'\t'"${value}"$'\n'
  fi

  _AGENT_AUTH_CACHE_FLAT="$updated"
}

agent_check_auth() {
  local cmd="$1"
  local model="${2:-}"
  local repo_dir="${3:-${REPO_DIR:-$(pwd)}}"
  local cache_key="$cmd"

  if agent_model_is_deepseek "$model"; then
    cache_key="$cmd:$model:$repo_dir"
  fi
  if agent_model_is_openrouter "$model"; then
    cache_key="$cmd:$model:$repo_dir"
  fi

  # Return cached result if available (valid for this process lifetime)
  local cached_rc
  if cached_rc="$(agent_auth_cache_get "$cache_key")"; then
    return "$cached_rc"
  fi

  case "$cmd" in
    native-openai|native-openrouter)
      agent_auth_cache_set "$cache_key" 0
      return 0
      ;;
    claude-deepseek)
      # claude-deepseek uses the claude binary + DeepSeek env; validate DEEPSEEK_API_KEY
      if ! _agent_check_deepseek_api_key "$repo_dir"; then
        agent_auth_cache_set "$cache_key" 1
        return 1
      fi
      ;;
    claude-openrouter)
      agent_openrouter_direct_disabled_message
      agent_auth_cache_set "$cache_key" 1
      return 1
      ;;
    claude)
      if agent_model_is_deepseek "$model"; then
        if ! agent_validate_deepseek_launch "$model" "$repo_dir"; then
          agent_auth_cache_set "$cache_key" 1
          return 1
        fi
        agent_auth_cache_set "$cache_key" 0
        return 0
      fi
      # Use 'claude auth status' which exits 0 when logged in
      if ! env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN claude auth status >/dev/null 2>&1; then
        echo "Error: Claude authentication required. Run: claude auth login" >&2
        agent_auth_cache_set "$cache_key" 1
        return 1
      fi
      ;;
    codex)
      # Check for auth file existence and non-empty (fast path)
      local auth_file="$HOME/.codex/auth.json"
      if [[ ! -s "$auth_file" ]]; then
        echo "Error: Codex authentication required. Run: codex login" >&2
        agent_auth_cache_set "$cache_key" 1
        return 1
      fi
      ;;
    *)
      # Unknown agent - assume authenticated (don't block unknown agents)
      agent_auth_cache_set "$cache_key" 0
      return 0
      ;;
  esac

  agent_auth_cache_set "$cache_key" 0
  return 0
}

# ============================================================================
# PROMPT BUILDERS
# ============================================================================
# Single source of truth for agent prompts. Used by both
# wavemill-orchestrator.sh (initial batch) and launch_task() (monitor loop).

agent_abort_feedback_text() {
  local agent_cmd="${1:-claude}" marker_path="$2"

  # Agent-agnostic: create the abort marker; orchestrator detects it (HOK-1177)
  echo "create $marker_path and stop working. The orchestrator will handle cleanup."
}

agent_exit_guard_text() {
  local agent_cmd="${1:-claude}" condition_text="$2"

  # Agent-agnostic: focus on artifact completion, not exit semantics (HOK-1177)
  echo "stop working until $condition_text"
}

agent_completion_text() {
  local agent_cmd="${1:-claude}" suffix="${2:-}"

  # Agent-agnostic: orchestrator handles termination detection (HOK-1177)
  if [[ -n "$suffix" ]]; then
    echo "stop working. The orchestrator will detect completion and proceed. $suffix"
  else
    echo "stop working. The orchestrator will detect completion and proceed."
  fi
}

agent_rubric_snippet() {
  local tools_dir="$1"
  local snippet_file="$tools_dir/prompts/agent-rubric-snippet.md"
  if [[ -f "$snippet_file" ]]; then
    cat "$snippet_file"
    return 0
  fi
  return 1
}

agent_runtime_resource_repo_dir() {
  # HOK-3100: must return the MILLED repo, not the install. Runtime resource
  # selection reads config from the repo being worked on and writes registry
  # entries into its `.wavemill/`; keying off the install path hid the milled
  # repo's own configuration. Mirrors `routing_repo_dir` in
  # `build_planning_prompt` / `build_review_prompt`.
  local wt_dir="$1"
  local root="${REPO_DIR:-$wt_dir}"

  if [[ -d "$root" ]]; then
    (cd "$root" && pwd)
  else
    printf '%s\n' "$root"
  fi
}

# Build the interactive (planning-mode) prompt.
#
# Args (positional):
#   $1 = title
#   $2 = issue
#   $3 = wt_dir
#   $4 = branch
#   $5 = base_branch
#   $6 = issue_context
#   $7 = status_file
#   $8 = tools_dir
#   $9 = slug
# Prints: the complete prompt to stdout
build_interactive_prompt() {
  local title="$1" issue="$2" wt_dir="$3" branch="$4" base_branch="$5"
  local issue_context="$6" status_file="$7" tools_dir="$8" slug="$9"
  local feature_dir="$wt_dir/features/$slug"
  local selected_task_path="$feature_dir/selected-task.json"
  local plan_path="$feature_dir/plan.md"
  local scope_finding_category
  scope_finding_category="$(npx tsx "$tools_dir/check-scope-finding-category.ts" --category)" || return 1

  cat <<_WVML_PROMPT_
You are working on: $title ($issue)

Repo worktree: $wt_dir
Branch: $branch
Base branch: $base_branch

$issue_context
---

## Status Reporting
Throughout your work, periodically update your status by running:
  echo '<short description of what you are doing right now>' > $status_file
Keep it under 50 chars. Update it at each major step (e.g. "reading codebase", "implementing auth handler", "running tests", "creating PR"). This feeds the Wavemill dashboard so the user can see your progress.

## Your Workflow

You have THREE phases. Do them in order.

### Phase 1: Planning (interactive)
Task context is pre-seeded at: $selected_task_path

1. Read the task context
2. Research the codebase to understand relevant code and patterns
3. Create a detailed implementation plan with phases
4. Save the plan to: $plan_path
5. Present the plan summary to the user and wait for approval

Do NOT proceed to Phase 2 until the user has approved the plan.
Do NOT create any approval marker files — the orchestrator handles plan approval.
If anything is unclear about the requirements, ask the user for clarification before finalizing the plan.

### Phase 2: Implementation
After plan approval:
1. Execute the plan phase by phase
2. Run tests/lint between phases — pause if anything fails

### Phase 3: Self-Review & PR
After implementation is complete and tests/lint pass, you MUST run the self-review tool.
This is a REQUIRED step — do not skip it or substitute your own review.

1. Run the self-review tool (up to 3 iterations):
   IMPORTANT: Run from your current directory (the worktree). Do NOT change directories.
   IMPORTANT: This tool calls the Claude API and takes 2-5 minutes. Configure your tool's built-in timeout (for Claude Code's Bash tool: \`timeout: 600000\` — 600000 ms = 10 minutes) so the call is not killed at the default cap. Do NOT prefix the command with the external \`timeout\` binary — it is not installed by default on macOS and will fail with \`command not found: timeout\`.
   npx tsx $tools_dir/review-changes.ts $base_branch --json
   - Exit code 0 = review passed → proceed to step 3
   - Exit code 1 = issues found → fix blockers and re-run (step 2)
   - Exit code 2 = error → log comprehensive diagnostics, record the final verdict as error, and proceed to step 3 without readiness certification
   The output is structured JSON with verdict, codeReviewFindings, and uiFindings.

   When exit code 2 occurs, you MUST log the following diagnostics to help debug the failure:
   \`\`\`
   ⚠️  Review tool failed with exit code 2

   Diagnostics:
   - Command: npx tsx $tools_dir/review-changes.ts $base_branch --json
   - Working directory: \$(pwd)
   - Tool path: $tools_dir/review-changes.ts
   - Tool exists: \$(ls -lh $tools_dir/review-changes.ts 2>&1 || echo "NOT FOUND")
   - Git root: \$(git rev-parse --show-toplevel 2>&1)
   - Current branch: \$(git rev-parse --abbrev-ref HEAD 2>&1)
   - Base branch exists: \$(git rev-parse --verify $base_branch 2>&1 || echo "NOT FOUND")
   - STDERR output: [paste the actual stderr from the failed command]

   Proceeding to PR creation. The mill (Ready → Tend) will run its own Ready gate and, if it publishes a handoff, apply wm:ready on your behalf. Do NOT add any wm:* label yourself.
   \`\`\`
   This diagnostic information is CRITICAL for debugging recurring tool failures.

2. For each iteration where issues are found:
   - Read the review JSON output carefully
   - Fix all blockers (severity: blocker) and straightforward warnings
   - Make targeted fixes only — do not refactor unrelated code
   - Run the review scope guard immediately before committing:
     npx tsx $tools_dir/check-review-scope.ts --repo-dir .
   - If the guard exits 1, do not commit a refused path. Restore each refused staged or working-tree path (\`git restore --staged --worktree -- <path>\`, or delete it when it is a new untracked file; the guard prints the exact commands) and re-run the guard; once it passes, commit the remaining in-scope fixes. Record every refused path as a finding in the review result, \`{"category":"$scope_finding_category","offendingPath":"<path>","message":"<why the change needs it>"}\`, with verdict \`not_ready\`, and finish the review normally — the mill returns the task to coding with those paths. A refused path that is already in committed history cannot be restored in place: record the same finding and finish with verdict \`not_ready\`. No review commit may be created while the guard refuses it, and never end the review without writing its result.
   - If the guard exits 2, scope could not be verified (tool/git failure — infrastructure, not a violation): capture the guard's stderr, note "review scope unverified (infrastructure)" in the commit message body and PR body, and proceed with the commit. Do not treat exit 2 as a scope violation.
   - If the guard exits 3, scope passed but no PR exists yet for this branch (the normal pre-PR state, not a violation): proceed exactly as for exit 0.
   - Commit fixes: git commit -m "fix: Address self-review findings (iteration N)"
   - Re-run the review tool (step 1)

3. Write the PR title ("$issue: <concise summary>") and body, and record them
   as prTitle and prBody in the review stage result, with any scope-violation
   findings from step 2 as findings. The mill opens the PR.
   The PR body MUST include:
   - A "## Summary" section with 2-4 bullet points describing what changed and why
   - A "## Changes" section listing the key files/modules modified
   - A "## Test plan" section describing how the changes were validated
   - A "## Self-review" section noting the review verdict and iterations run
4. Name $issue in the PR title

Success criteria:
- [ ] Implementation matches plan and issue requirements
- [ ] Lint/tests pass
- [ ] Self-review tool executed (npx tsx $tools_dir/review-changes.ts)
- [ ] No regressions
- [ ] PR created with descriptive summary linked to $issue

### Phase 4: Review & Respond
After creating the PR:
1. Present a brief summary of what was implemented and any decisions you made
2. Remain available — the user may have questions, want changes, or need you to address CI failures
3. If asked to make changes, push them to the same branch to update the PR
4. Do NOT exit until the user confirms they are done

Start with Phase 1 now. Read the task context and begin researching.
_WVML_PROMPT_
}

# Build the routing phase prompt.
# This phase determines which models to use for planning/coding/review.
#
# Args (positional):
#   $1 = title
#   $2 = issue
#   $3 = wt_dir
#   $4 = branch
#   $5 = base_branch
#   $6 = issue_context
#   $7 = status_file
#   $8 = tools_dir
#   $9 = slug
# Prints: the complete prompt to stdout
build_routing_prompt() {
  local title="$1" issue="$2" wt_dir="$3" branch="$4" base_branch="$5"
  local issue_context="$6" status_file="$7" tools_dir="$8" slug="$9"
  local feature_dir="$wt_dir/features/$slug"
  local selected_task_path="$feature_dir/selected-task.json"
  local routing_path="$feature_dir/.routing-complete"

  cat <<_WVML_PROMPT_
You are working on: $title ($issue)

Repo worktree: $wt_dir
Branch: $branch
Base branch: $base_branch

$issue_context
---

## Status Reporting
Throughout your work, periodically update your status by running:
  echo '<short description of what you are doing right now>' > $status_file
Keep it under 50 chars. Update it at each major step.

## Your Task: Workflow Routing

You are in the **ROUTING PHASE** of a multi-phase workflow. Your job is to:

1. Analyze the task requirements
2. Determine the optimal model for each workflow phase:
   - **Planner**: Model for creating the implementation plan
   - **Coder**: Model for implementing the feature/fix
   - **Reviewer**: Model for self-review and PR creation
3. Recommend the workflow depth/mode for each phase

### Steps

1. Read the task context above and understand the requirements
2. Run the routing tool to get recommendations:
   npx tsx $tools_dir/route-task.ts --json --file "$selected_task_path" --repo-dir "$wt_dir"

3. Save the routing results to $routing_path as JSON:
   {
     "planner": "gpt-5.6-terra",
     "coder": "gpt-5.6-terra",
     "reviewer": "gpt-5.6-terra",
     "planDepth": "light",
     "codeDepth": "medium",
     "reviewMode": "static"
   }

4. Report completion with a brief summary of the routing decisions

### Success Criteria
- [ ] Routing tool executed successfully
- [ ] Results saved to $routing_path
- [ ] JSON is valid and contains all required fields

### Important Notes
- Use the routing tool's recommendations directly - don't override them
- If the routing tool fails, use sensible defaults:
  - planner: gpt-5.6-terra
  - coder: gpt-5.6-terra
  - reviewer: gpt-5.6-terra
  - planDepth: light
  - codeDepth: medium
  - reviewMode: static

After completing the routing, your work is done. The next phase (planning) will be launched automatically.
_WVML_PROMPT_
}

# Build the planning phase prompt.
# This phase expands the task packet and creates an implementation plan.
#
# Args (positional):
#   $1 = title
#   $2 = issue
#   $3 = wt_dir
#   $4 = branch
#   $5 = base_branch
#   $6 = issue_context
#   $7 = status_file
#   $8 = tools_dir
#   $9 = slug
#   $10 = plan_depth
#   $11 = agent_cmd
#   $12 = operating_mode
# Prints: the complete prompt to stdout
build_planning_prompt() {
  local title="$1" issue="$2" wt_dir="$3" branch="$4" base_branch="$5"
  local issue_context="$6" status_file="$7" tools_dir="$8" slug="$9"
  local plan_depth="${10:-light}" agent_cmd="${11:-claude}" operating_mode="${12:-normal}"
  local feature_dir="$wt_dir/features/$slug"
  local task_context_path="$feature_dir/selected-task.json"
  local plan_path="$feature_dir/plan.md"
  local rubric_snippet=""
  local abort_feedback_instruction exit_guard_text approved_completion_text
  abort_feedback_instruction="$(agent_abort_feedback_text "$agent_cmd" "$feature_dir/.workflow-aborted")"
  exit_guard_text="$(agent_exit_guard_text "$agent_cmd" "the user has explicitly approved your plan")"
  approved_completion_text="$(agent_completion_text "$agent_cmd" "The next phase will be launched automatically.")"

  # Build depth-specific guidance
  local depth_guidance
  if [[ "$plan_depth" == "deep" ]]; then
    depth_guidance="- Create a comprehensive, detailed plan with substeps
- Research multiple approaches and justify your choice
- Document all architectural decisions
- Include detailed test scenarios"
  elif [[ "$plan_depth" == "medium" ]]; then
    depth_guidance="- Create a moderately detailed plan with clear substeps
- Research the primary approach and note relevant alternatives
- Document the key architectural decisions
- Include test coverage for the main paths and likely edge cases"
  else
    depth_guidance="- Create a concise plan focused on the critical path
- Document key decisions and approach
- Include basic test coverage"
  fi

  local plan_mode_guidance=""
  case "$operating_mode" in
    constrained)
      plan_mode_guidance="## ⚠️  CONSTRAINED MODE

Scope the plan conservatively:
- Prefer phased plans where Phase 1 is a standalone shippable unit.
- Flag any step that touches more than 10 files as a stretch goal."
      ;;
    survival)
      plan_mode_guidance="## ⚠️  SURVIVAL MODE

Scope the plan to the minimum viable change:
- Plan for at most 5 files changed.
- Prefer a single narrow implementation phase plus validation.
- Explicitly mark non-critical follow-up work as deferred."
      ;;
  esac

  # Load template and fill placeholders
  local template_file="$tools_dir/prompts/planning-phase.md"
  local template_content
  local resolver_tool="$tools_dir/resolve-runtime-resource.ts"
  local resource_repo_dir
  resource_repo_dir="$(agent_runtime_resource_repo_dir "$wt_dir")"
  if [[ -f "$resolver_tool" ]] && agent_runtime_resource_selection_enabled "$resource_repo_dir" "planner"; then
    local resolved_json
    if resolved_json="$(agent_run_tsx_tool "$resolver_tool" --surface planner --repo-dir "$resource_repo_dir" --json 2>/dev/null)" \
      && template_content="$(printf '%s' "$resolved_json" | jq -er '.content')" ; then
      :
    else
      echo "[warn] Failed to resolve planner runtime resource, falling back to $template_file" >&2
      template_content=""
    fi
  fi
  if [[ -z "${template_content:-}" && -f "$template_file" ]]; then
    template_content=$(cat "$template_file")
  fi
  if [[ -n "${template_content:-}" ]]; then
    template_content="${template_content//\{\{PLAN_DEPTH\}\}/$plan_depth}"
    template_content="${template_content//\{\{SLUG\}\}/$slug}"
    template_content="${template_content//\{\{TOOLS_DIR\}\}/$tools_dir}"
    template_content="${template_content//\{\{ISSUE\}\}/$issue}"
    template_content="${template_content//\{\{WT_DIR\}\}/$wt_dir}"
    template_content="${template_content//\{\{FEATURE_DIR\}\}/$feature_dir}"
    template_content="${template_content//\{\{TASK_CONTEXT_PATH\}\}/$task_context_path}"
    template_content="${template_content//\{\{PLAN_PATH\}\}/$plan_path}"
    template_content="${template_content//\{\{DEPTH_GUIDANCE\}\}/$depth_guidance}"
    template_content="${template_content//\{\{PLAN_MODE_GUIDANCE\}\}/$plan_mode_guidance}"
  elif [[ ! -f "$template_file" ]]; then
    template_content="[ERROR: Planning template not found at $template_file]"
  fi
  if ! rubric_snippet="$(agent_rubric_snippet "$tools_dir")"; then
    rubric_snippet=""
  fi

  cat <<_WVML_PROMPT_
You are working on: $title ($issue)

Repo worktree: $wt_dir
Branch: $branch
Base branch: $base_branch

$issue_context
---

## Status Reporting
Throughout your work, periodically update your status by running:
  echo '<short description of what you are doing right now>' > $status_file
Keep it under 50 chars. Update it at each major step.

$rubric_snippet

$template_content

### IMPORTANT: Handling User Feedback During This Phase

You may receive text feedback from the user while you are working on this phase.
User feedback is GUIDANCE to improve your approach — it is NOT a signal to complete the phase.

When you receive user feedback:
- DO: Read and incorporate the feedback into your ongoing work
- DO: Adjust your approach based on the guidance
- DO: Continue working until the phase requirements are genuinely complete
- DO: If the user asks to stop, abort, close the issue, or discontinue work, $abort_feedback_instruction
- DO NOT: Interpret feedback as "wrap up now" or "move to next phase"
- DO NOT: Create the phase completion marker if the user wants to stop
- DO: After the user explicitly approves, create the approval marker: touch "$feature_dir/.plan-approved"
- DO NOT: $exit_guard_text
- DO NOT: Edit any files outside of $feature_dir/
- DO NOT: Create git commits with source code changes
- DO NOT: Start implementing the plan before or after approval

After the user approves your plan, create "$feature_dir/.plan-approved" and then $approved_completion_text
_WVML_PROMPT_
}

# Build the coding phase prompt.
# This phase executes the implementation plan.
#
# Args (positional):
#   $1 = title
#   $2 = issue
#   $3 = wt_dir
#   $4 = branch
#   $5 = base_branch
#   $6 = issue_context
#   $7 = status_file
#   $8 = tools_dir
#   $9 = slug
#   $10 = code_depth
#   $11 = agent_cmd
#   $12 = operating_mode
# Prints: the complete prompt to stdout
build_coding_prompt() {
  local title="$1" issue="$2" wt_dir="$3" branch="$4" base_branch="$5"
  local issue_context="$6" status_file="$7" tools_dir="$8" slug="$9"
  local code_depth="${10:-medium}" agent_cmd="${11:-claude}" operating_mode="${12:-normal}"
  local feature_dir="$wt_dir/features/$slug"
  local plan_path="$feature_dir/plan.md"
  local rubric_snippet=""
  local abort_feedback_instruction exit_guard_text coding_completion_text
  abort_feedback_instruction="$(agent_abort_feedback_text "$agent_cmd" "$feature_dir/.workflow-aborted")"
  exit_guard_text="$(agent_exit_guard_text "$agent_cmd" "ALL phase requirements are met")"
  coding_completion_text="$(agent_completion_text "$agent_cmd" "The next phase will be launched automatically.")"

  # Build depth-specific guidance
  local depth_guidance
  if [[ "$code_depth" == "deep" ]]; then
    depth_guidance="- Implement comprehensive error handling
- Add extensive test coverage
- Consider edge cases and performance
- Add detailed inline documentation"
  elif [[ "$code_depth" == "light" ]]; then
    depth_guidance="- Focus on the happy path
- Basic error handling only
- Minimal test coverage"
  else
    depth_guidance="- Implement core functionality with good error handling
- Add reasonable test coverage
- Handle common edge cases"
  fi

  local mode_guidance=""
  case "$operating_mode" in
    constrained)
      mode_guidance="## ⚠️  CONSTRAINED MODE (quota degrading)

Apply tighter scope to conserve model capacity:
- Limit changes to files directly required by the plan (aim for 10 files or fewer).
- Commit after each plan phase before moving to the next phase.
- Run \`bash tests/run-related.sh\` after each plan phase, not just at the end.
- If a phase grows beyond the stated scope, stop at the safest checkpoint and document the remaining work in your commit message."
      ;;
    survival)
      mode_guidance="## ⚠️  SURVIVAL MODE (quota exhausted)

Apply minimal scope. A focused small PR is better than a large incomplete one:
- Limit changes to at most 5 files. If more are needed, implement only the critical path and document deferrals.
- Commit after every 1-2 file changes; do not batch large edit sets.
- Run \`bash tests/run-related.sh\` after every commit to catch regressions early.
- Scope is reduced here, so the confidence you record in the completion marker matters more than usual:
  prefer '\"confidence\":\"low\"' whenever correctness is uncertain even after validation, so review scrutinizes it."
      ;;
  esac

  # Load template and fill placeholders
  local template_file="$tools_dir/prompts/coding-phase.md"
  local template_content
  if [[ -f "$template_file" ]]; then
    template_content=$(cat "$template_file")
    template_content="${template_content//\{\{CODE_DEPTH\}\}/$code_depth}"
    template_content="${template_content//\{\{SLUG\}\}/$slug}"
    template_content="${template_content//\{\{FEATURE_DIR\}\}/$feature_dir}"
    template_content="${template_content//\{\{PLAN_PATH\}\}/$plan_path}"
    template_content="${template_content//\{\{DEPTH_GUIDANCE\}\}/$depth_guidance}"
    template_content="${template_content//\{\{MODE_GUIDANCE\}\}/$mode_guidance}"
  else
    template_content="[ERROR: Coding template not found at $template_file]"
  fi
  if ! rubric_snippet="$(agent_rubric_snippet "$tools_dir")"; then
    rubric_snippet=""
  fi

  cat <<_WVML_PROMPT_
You are working on: $title ($issue)

Repo worktree: $wt_dir
Branch: $branch
Base branch: $base_branch

$issue_context
---

## Status Reporting
Throughout your work, periodically update your status by running:
  echo '<short description of what you are doing right now>' > $status_file
Keep it under 50 chars. Update it at each major step.

$rubric_snippet

$template_content

### IMPORTANT: Handling User Feedback During This Phase

You may receive text feedback from the user while you are working on this phase.
User feedback is GUIDANCE to improve your approach — it is NOT a signal to complete the phase.

When you receive user feedback:
- DO: Read and incorporate the feedback into your ongoing work
- DO: Adjust your approach based on the guidance
- DO: Continue working until the phase requirements are genuinely complete
- DO: If the user asks to stop, abort, close the issue, or discontinue work, $abort_feedback_instruction
- DO NOT: Interpret feedback as "wrap up now" or "move to next phase"
- DO NOT: Create the phase completion marker if the user wants to stop
- DO NOT: Create .coding-complete just because you received feedback
- DO NOT: $exit_guard_text
- DO NOT: Create a PR or run gh pr create
- DO NOT: Run the self-review tool

### Pre-Completion Checklist

Before creating .coding-complete, verify ALL of these are true:
- All phases from plan.md are implemented
- \`bash tests/run-related.sh\` passes (focused subset, under 60 s; refuses \`npm test\` and unsharded \`tests/run-*.sh\`)
- No compilation errors
- Changes are committed to git
If ANY item is false, continue working. Do NOT create the marker.

### When Verification Is Blocked

Write "$feature_dir/.coding-blocked-completion.json" only when ALL of these are true:
- Scoped implementation is complete.
- Relevant changes are committed.
- Targeted/scoped verification passed.
- Remaining verification blockers are clearly unrelated, pre-existing, or environmental.
- You are not comfortable creating .coding-complete.

Use this compact JSON shape:

    {
      "stage": "coding",
      "implementationComplete": true,
      "committed": true,
      "commit": "abc1234",
      "passingChecks": ["targeted test command"],
      "blockingChecks": ["repo-level command that failed"],
      "blockingReason": "baseline_tests_failing",
      "evidence": "Short summary of why the failure is unrelated.",
      "recommendedAction": "advance_to_review"
    }

Allowed agent-facing blockingReason values: repo_verification_blocked, environment_blocked, baseline_tests_failing.
The recommendedAction for review handoff is advance_to_review.

.coding-complete remains the preferred signal when full verification passes. The blocked-completion artifact is not a substitute for incomplete implementation, uncommitted work, or skipped scoped verification.

After implementation is complete and tests pass, create "$feature_dir/.coding-complete", then $coding_completion_text
_WVML_PROMPT_
}

# Build a narrow prompt for automatic merge-conflict resolution in an existing PR worktree.
#
# HOK-3385: the mill has already merged origin/<base> into the branch through
# updateBranchWithBase and left the merge in progress on conflict. The agent
# only resolves the conflicted files, stages them, and commits — it never
# fetches, merges, or rebases itself (a native agent has no such tools).
#
# Args:
#   $1 = pr_number
#   $2 = branch
#   $3 = wt_dir
#   $4 = status_file
#   $5 = base_branch
#   $6 = conflicted files (space-separated, optional)
build_conflict_resolution_prompt() {
  local pr_number="$1" branch="$2" wt_dir="$3" status_file="$4" base_branch="${5:-main}" conflict_files="${6:-}"

  local files_section="" f
  if [[ -n "$conflict_files" ]]; then
    files_section=$'\nConflicted files:\n'
    for f in $conflict_files; do
      files_section+="- $f"$'\n'
    done
  fi

  cat <<_WVML_PROMPT_
You are resolving merge conflicts for open PR #$pr_number.

Repo worktree: $wt_dir
Branch: $branch
Base branch: $base_branch

The workflow automation has already merged origin/$base_branch into this
branch, and the merge stopped on conflicts. The merge is still in progress in
this worktree: the conflicted files contain conflict markers and are unmerged
in the index.
$files_section
Scope:
- Resolve the conflicted hunks only. Do not start a new merge or rebase, and do not fetch.
- Do not do new feature work or refactors unless strictly required to complete the merge.
- Preserve the existing branch intent, and keep both sides' intent where both apply.

Status Reporting:
Throughout your work, periodically update your status by running:
  echo '<short description of what you are doing right now>' > $status_file
Keep it under 50 chars. Update it at each major step.

Required process:
1. Inspect the in-progress merge: git status lists the unmerged files.
2. Edit each conflicted file to resolve its conflict markers with the smallest safe changes.
3. Stage each resolved file with git add.
4. Run relevant validation for touched code. At minimum, run lint and typecheck if available.
5. Commit the resolution (this completes the in-progress merge) with this exact message:
   fix: Resolve merge conflicts with $base_branch

Do not push. The workflow automation publishes the branch for you (HOK-3370).

Failure handling:
- If you cannot resolve the conflicts safely, stop without broad code changes.
- Leave a clear explanation of the blocker in your final response.
- Do not create markers or a PR. Workflow automation will handle follow-up.
_WVML_PROMPT_
}

# Build a narrow prompt for automatic remediation of a fixable ready-check failure.
#
# Args:
#   $1 = pr_number
#   $2 = branch
#   $3 = wt_dir
#   $4 = status_file
#   $5 = base_branch
#   $6 = attempt_number
#   $7 = max_attempts
#   $8 = failed_checks_summary
#   $9 = ready_result_path
build_ready_remediation_prompt() {
  local pr_number="$1" branch="$2" wt_dir="$3" status_file="$4" base_branch="${5:-main}"
  local attempt_number="$6" max_attempts="$7" failed_checks_summary="$8" ready_result_path="$9"

  cat <<_WVML_PROMPT_
You are remediating a ready-check failure for open PR #$pr_number.

Repo worktree: $wt_dir
Branch: $branch
Base branch: $base_branch
Attempt: $attempt_number/$max_attempts
Failing checks: $failed_checks_summary
Ready result JSON: $ready_result_path

Scope:
- Fix only the ready-check failure.
- Keep changes narrow and directly tied to the failing CI signal.
- Do not do broad refactors or unrelated cleanup.

Status Reporting:
Throughout your work, periodically update your status by running:
  echo '<short description of what you are doing right now>' > $status_file
Keep it under 50 chars. Update it at each major step.

Required process:
1. Inspect the PR checks:
   gh pr checks $pr_number
2. Inspect the failing workflow logs:
   gh run list -L 1 --branch $branch
   gh run view --log-failed
3. Reproduce the failure locally by running the exact failing test or lint command from the repo.
4. Fix the problem with the smallest safe code change.
5. Run relevant validation for the touched code.
6. Commit with this exact message:
   fix: Resolve ready-check failure (attempt $attempt_number/$max_attempts)

Do not push. The workflow automation publishes the branch for you (HOK-3370).

Do not:
- Create a new PR (never run gh pr create)
- Create workflow markers
- Run the self-review tool
- Edit the task packet

Failure handling:
- If you cannot safely fix the issue, stop without broad code changes.
- Leave a short explanation of the blocker in your final response.
- Do not create markers or a PR. Workflow automation will handle follow-up.
_WVML_PROMPT_
}

# Build the review phase prompt.
# This phase runs self-review and creates the PR.
#
# Args (positional):
#   $1 = title
#   $2 = issue
#   $3 = wt_dir
#   $4 = branch
#   $5 = base_branch
#   $6 = issue_context
#   $7 = status_file
#   $8 = tools_dir
#   $9 = slug
#   $10 = reviewer_model (optional: recommended reviewer model)
#   $11 = review_mode (optional: recommended review mode)
#   $12 = agent_cmd
#   $13 = operating_mode
# Prints: the complete prompt to stdout
build_review_prompt() {
  local title="$1" issue="$2" wt_dir="$3" branch="$4" base_branch="$5"
  local issue_context="$6" status_file="$7" tools_dir="$8" slug="$9"
  local reviewer_model="${10:-}" review_mode="${11:-static}" agent_cmd="${12:-claude}" operating_mode="${13:-normal}"
  local feature_dir="$wt_dir/features/$slug"
  local abort_feedback_instruction exit_guard_text review_completion_text
  local scope_finding_category
  scope_finding_category="$(npx tsx "$tools_dir/check-scope-finding-category.ts" --category)" || return 1
  abort_feedback_instruction="$(agent_abort_feedback_text "$agent_cmd" "$feature_dir/.workflow-aborted")"
  exit_guard_text="$(agent_exit_guard_text "$agent_cmd" "the PR is created and all review steps are done")"
  review_completion_text="$(agent_completion_text "$agent_cmd")"

  # The routed reviewer performs the review analysis itself (HOK-3247):
  # review-changes.ts takes it as --model and runs it on its own executable.
  # Empty model → no flag at all (never `--model ""`). The id is single-quoted
  # so a bracketed variant like `claude-opus-4-6[1m]` is not shell-globbed;
  # an id with characters outside the model-id charset is dropped.
  local reviewer_model_arg=""
  if [[ -n "$reviewer_model" ]]; then
    if [[ "$reviewer_model" =~ ^[A-Za-z0-9._/:@+-]+(\[[A-Za-z0-9._-]+\])?$ ]]; then
      reviewer_model_arg=" --model '${reviewer_model}'"
    else
      echo "[warn] build_review_prompt: ignoring reviewer model with unexpected characters: $reviewer_model" >&2
    fi
  fi

  # Build mode-specific guidance
  local mode_guidance
  case "$review_mode" in
    static)
      mode_guidance="- Run static analysis only (fast)
- Fix critical issues found"
      ;;
    llm)
      mode_guidance="- Run LLM-based review (comprehensive)
- Fix all blockers and critical warnings"
      ;;
    static+llm)
      mode_guidance="- Run both static and LLM review (thorough)
- Fix all blockers and most warnings"
      ;;
    none)
      mode_guidance="- Skip review tool, proceed directly to PR"
      ;;
  esac

  local draft_pr_instruction=""
  if [[ "$operating_mode" == "survival" ]]; then
    draft_pr_instruction="## ⚠️  SURVIVAL MODE - Draft PR fallback

Read the coding confidence signal from the completion marker:
\`\`\`bash
coding_confidence=\$(jq -r '.confidence // empty' \"$feature_dir/.coding-complete\" 2>/dev/null)
\`\`\`

If \`\$coding_confidence\` is \`low\`, or if the initial self-review run exits 1:
- Ask the mill to open the PR as a draft: add \`prDraft: true\` to the review artifacts you record in step 4.
- Do not iterate through more than one review-fix cycle before recording the result.
- Note the low-confidence or failed-review reason in the PR description."
  fi

  local operating_mode_guidance=""
  case "$operating_mode" in
    constrained)
      operating_mode_guidance="## Scoped review (constrained quota)

The reviewer is operating in degraded scoped-review mode.
- Pass \`--operating-mode constrained\` to \`review-changes.ts\`.
- The review covers only syntax, contract violations, obvious regressions, and test-coverage gaps.
- After the final review run, read \`needs_stronger_reviewer\` and \`stronger_reviewer_reason\` from the JSON output.
- If the flag is true, prefix the PR title with \`[needs-stronger-reviewer]\`, add a \`## ⚠️ Needs Stronger Reviewer\` section near the top of the PR body, and attempt \`gh pr edit \"\$PR_URL\" --add-label needs-stronger-reviewer\`.
- If the label edit fails because the label is missing, do not fail the phase; mention that in the PR body."
      ;;
    survival)
      operating_mode_guidance="## Scoped review (survival quota)

The reviewer is operating in degraded scoped-review mode.
- Pass \`--operating-mode survival\` to \`review-changes.ts\`.
- The review covers only syntax, contract violations, obvious regressions, and test-coverage gaps.
- After the final review run, read \`needs_stronger_reviewer\` and \`stronger_reviewer_reason\` from the JSON output.
- If the flag is true, prefix the PR title with \`[needs-stronger-reviewer]\`, add a \`## ⚠️ Needs Stronger Reviewer\` section near the top of the PR body, and attempt \`gh pr edit \"\$PR_URL\" --add-label needs-stronger-reviewer\`.
- If the label edit fails because the label is missing, do not fail the phase; mention that in the PR body."
      ;;
  esac

  # Load template and fill placeholders
  local template_file="$tools_dir/prompts/review-phase.md"
  local template_content
  local resolver_tool="$tools_dir/resolve-runtime-resource.ts"
  local resource_repo_dir
  resource_repo_dir="$(agent_runtime_resource_repo_dir "$wt_dir")"
  if [[ -f "$resolver_tool" ]] && agent_runtime_resource_selection_enabled "$resource_repo_dir" "reviewer"; then
    local resolved_json
    if resolved_json="$(agent_run_tsx_tool "$resolver_tool" --surface reviewer --repo-dir "$resource_repo_dir" --json 2>/dev/null)" \
      && template_content="$(printf '%s' "$resolved_json" | jq -er '.content')" ; then
      :
    else
      echo "[warn] Failed to resolve reviewer runtime resource, falling back to $template_file" >&2
      template_content=""
    fi
  fi
  if [[ -z "${template_content:-}" && -f "$template_file" ]]; then
    template_content=$(cat "$template_file")
  fi
  if [[ -n "${template_content:-}" ]]; then
    template_content="${template_content//\{\{REVIEW_MODE\}\}/$review_mode}"
    template_content="${template_content//\{\{TOOLS_DIR\}\}/$tools_dir}"
    template_content="${template_content//\{\{BASE_BRANCH\}\}/$base_branch}"
    template_content="${template_content//\{\{ISSUE\}\}/$issue}"
    template_content="${template_content//\{\{SLUG\}\}/$slug}"
    template_content="${template_content//\{\{FEATURE_DIR\}\}/$feature_dir}"
    template_content="${template_content//\{\{REVIEWER_MODEL_ARG\}\}/$reviewer_model_arg}"
    # Legacy runtime-selected templates may still carry the retired
    # router-recommendation placeholder; render it empty.
    template_content="${template_content//\{\{REVIEWER_NOTE\}\}/}"
    template_content="${template_content//\{\{MODE_GUIDANCE\}\}/$mode_guidance}"
    template_content="${template_content//\{\{OPERATING_MODE_GUIDANCE\}\}/$operating_mode_guidance}"
    template_content="${template_content//\{\{OPERATING_MODE\}\}/$operating_mode}"
    template_content="${template_content//\{\{DRAFT_PR_INSTRUCTION\}\}/$draft_pr_instruction}"
  elif [[ ! -f "$template_file" ]]; then
    template_content="[ERROR: Review template not found at $template_file]"
  fi

  cat <<_WVML_PROMPT_
You are working on: $title ($issue)

Repo worktree: $wt_dir
Branch: $branch
Base branch: $base_branch

$issue_context
---

## Status Reporting
Throughout your work, periodically update your status by running:
  echo '<short description of what you are doing right now>' > $status_file
Keep it under 50 chars. Update it at each major step.

$template_content

### IMPORTANT: Handling User Feedback During This Phase

You may receive text feedback from the user while you are working on this phase.
User feedback is GUIDANCE to improve your approach — it is NOT a signal to complete the phase.

When you receive user feedback:
- DO: Read and incorporate the feedback into your ongoing work
- DO: Adjust your approach based on the guidance
- DO: Continue working until the review and PR creation are genuinely complete
- DO: If the user asks to stop, abort, close the issue, or discontinue work, $abort_feedback_instruction
- DO NOT: Interpret feedback as "wrap up now"
- DO NOT: Create additional completion output if the user wants to stop
- DO NOT: Skip remaining review steps or rush the PR just because you received feedback
- DO NOT: $exit_guard_text

After creating the PR, report the PR URL to the user, then $review_completion_text
_WVML_PROMPT_
}


# ============================================================================
# AGENT LAUNCH — AUTONOMOUS (SKIP) MODE
# ============================================================================

# Launch an agent in autonomous mode inside a tmux window.
# The agent receives a pre-written instructions file and runs without
# interactive user input.
#
# Args:
#   $1 = tmux session name
#   $2 = tmux window name
#   $3 = path to instructions file
#   $4 = agent command name
#   $5 = model ID (optional — when set, passes --model flag to the agent CLI)
#   $6 = issue ID (optional — enables lifecycle status tracking)
agent_launch_autonomous() {
  local session="$1"
  local window="$2"
  local instr_file="$3"
  local agent_cmd="$4"
  local model="${5:-}"
  local issue="${6:-}"
  local hooks_dir dashboard_pid
  hooks_dir="$(agent_hooks_dir)"
  dashboard_pid="$(agent_resolve_dashboard_pid "$session")"
  local repo_dir="${REPO_DIR:-$(pwd)}"
  local role feature_dir launch_phase phase_env
  launch_phase="$(agent_normalize_launch_phase "$window" "$instr_file" 2>/dev/null || true)"
  role="$(agent_role_from_phase "$launch_phase" 2>/dev/null || true)"
  feature_dir="$(task_feature_dir_resolve "$issue" "${STATE_FILE:-$repo_dir/.wavemill/workflow-state.json}" "$repo_dir" | awk -F '\t' '$1 == "registered" {print $2}')"
  phase_env="${launch_phase:-$window}"
  local ownership_kind
  ownership_kind="$(session_ownership_kind_for_launch "$launch_phase")"

  if [[ -n "$model" ]] && ! agent_validate_model "$model" "${REPO_DIR:-$(pwd)}" >/dev/null 2>&1; then
    echo "Error: invalid model selector '$model' for $agent_cmd" >&2
    return 1
  fi

  if [[ -n "$model" ]]; then
    model="$(agent_resolve_model "${role:-coder}" "$model" "$repo_dir")"

    # Preflight check: ensure the model is launchable (handles retired models with successors)
    if ! resolved_model="$(agent_model_launch_preflight "$model" "${launch_phase:-coding}" "$repo_dir")"; then
      return 1
    fi
    model="$resolved_model"

    local resolved_agent
    if ! resolved_agent="$(agent_resolve_from_model "$model" "${launch_phase:-coding}")"; then
      return 1
    fi
    if [[ "$resolved_agent" != "$agent_cmd" ]]; then
      echo "Error: launch agent mismatch for model $model: route resolved $resolved_agent, requested $agent_cmd" >&2
      return 1
    fi
  fi

  local model_flag=""
  if [[ -n "$model" ]]; then
    model_flag=" --model $model"
  fi

  local native_phase="$launch_phase"
  local native_model=""
  local linear_issue
  linear_issue="$(task_identity_linear_id "$issue" 2>/dev/null || printf '%s\n' "$issue")"
  local state_file="${STATE_FILE:-$repo_dir/.wavemill/workflow-state.json}"
  local worktree_dir feature_slug
  worktree_dir="$(task_worktree_resolve "$issue" "$state_file" | awk -F '\t' '$1 == "registered" {print $2}')"
  feature_slug="$(task_feature_slug_resolve "$issue" "$state_file" 2>/dev/null || true)"
  if agent_is_native_cmd "$agent_cmd"; then
    if ! agent_native_launch_preflight "$issue" "$agent_cmd" "$native_phase" "$model" "$repo_dir"; then
      return 1
    fi
    native_model="$(printf '%s' "$AGENT_NATIVE_LAUNCH_LAST_JSON" | jq -r '.model // empty' 2>/dev/null)"
  fi

  local target
  target="$(agent_tmux_target "$session" "$window")" || return 1
  local tmux_guard_exports
  tmux_guard_exports="$(agent_tmux_guard_export_command "$target" "$session" "$issue" "$agent_cmd")" || return 1

  agent_write_initial_status "$session" "$issue"
  agent_supersede_terminal_hook "$session" "$issue" "$feature_dir"
  if [[ -n "$role" && -n "$model" ]]; then
    routing_emit_phase "$role" "$model" "$repo_dir" "$feature_dir" || true
  fi

  # Wrap agent command so exit status is visible and the shell survives
  case "$agent_cmd" in
    native-openai|native-openrouter)
      local launcher="/tmp/${session}-${issue}-autonomous-launcher.sh"
      if ! agent_write_native_launcher "$launcher" "$native_phase" "$session" "$issue" "$linear_issue" \
        "$dashboard_pid" "${native_model:-$model}" "$repo_dir" "$worktree_dir" "$feature_slug"; then
        echo "Error: native agent '$agent_cmd' does not support autonomous phase '$native_phase'" >&2
        return 1
      fi
      chmod +x "$launcher"
      local launcher_cmd
      printf -v launcher_cmd '%q' "$launcher"
      agent_send_tmux_guarded_command "$target" "$launcher_cmd" "$tmux_guard_exports"
      ;;
    claude-deepseek)
      local tools_dir="${TOOLS_DIR:-$(agent_wavemill_tools_dir)}"
      local lib_dir="${tools_dir%/tools}/shared/lib"
      local launcher="/tmp/${session}-${issue}-autonomous-launcher.sh"
      local env_block resolved_model

      # Validate credentials and resolve env before touching tmux — fail-fast.
      env_block="$(
        cd "$lib_dir" &&
        agent_run_tsx_tool "$tools_dir/launch-claude-deepseek.ts" \
          --repo "$repo_dir" \
          --session "$session" \
          --issue "$issue" \
          ${model:+--model "$model"}
      )" || {
        echo "Error: claude-deepseek pre-launch validation failed" >&2
        return 1
      }

      # Extract resolved model from env block (ANTHROPIC_MODEL line)
      resolved_model="$(printf '%s\n' "$env_block" | grep '^ANTHROPIC_MODEL=' | head -1 | sed "s/^ANTHROPIC_MODEL='//;s/'$//")"
      local deepseek_state_dir
      deepseek_state_dir="$(printf '%s\n' "$env_block" | grep '^WAVEMILL_DEEPSEEK_STATE_DIR=' | head -1 | sed "s/^WAVEMILL_DEEPSEEK_STATE_DIR='//;s/'$//")"
      local effective_model_flag=""
      if [[ -n "$resolved_model" ]]; then
        effective_model_flag=" --model $resolved_model"
      fi

      cat > "$launcher" <<LAUNCHEOF
#!/bin/bash
set -euo pipefail
export WAVEMILL_SESSION='$session'
export WAVEMILL_ISSUE='$issue'
export WAVEMILL_LINEAR_ISSUE='$linear_issue'
export WAVEMILL_DASHBOARD_PID='$dashboard_pid'
export WAVEMILL_PHASE='$phase_env'
export WAVEMILL_RESOLVED_MODEL='${resolved_model:-$model}'
# Resolve credentials at runtime (not embedded in script)
tools_dir='$tools_dir'
lib_dir='$lib_dir'
env_block="\$(cd "\$lib_dir" && npx tsx "\$tools_dir/launch-claude-deepseek.ts" --repo '$repo_dir' --session '$session' --issue '$issue'${model:+ --model '$model'} 2>&1)"
launch_rc=\$?
if [[ "\$launch_rc" -eq 2 ]]; then
  echo "Error: Missing DeepSeek API key. Set DEEPSEEK_API_KEY before launching." >&2
  exit 2
elif [[ "\$launch_rc" -ne 0 ]]; then
  echo "Error: claude-deepseek launcher failed (rc=\$launch_rc): \$env_block" >&2
  exit 1
fi
$(agent_deepseek_gh_wrapper_snippet "$deepseek_state_dir")
eval "\$env_block"
$(agent_claude_isolated_home_seed_snippet)
$(session_ownership_launch_snippet "$feature_dir" claude-code "$ownership_kind" "${resolved_model:-$model}" "$issue" "${STATE_FILE:-$repo_dir/.wavemill/workflow-state.json}" explicit-key)
$(agent_claude_start_precondition_snippet)
cat '$instr_file' | claude${effective_model_flag} --session-id "\$WM_SESSION_REF" --dangerously-skip-permissions
echo "[wavemill] Agent exited (\$?)"
LAUNCHEOF
      chmod +x "$launcher"
      agent_launch_exit_trap_inject "$launcher" "$issue" "$feature_dir" "${ownership_kind:-${phase_env:-}}"
      local launcher_cmd
      printf -v launcher_cmd '%q' "$launcher"
      agent_send_tmux_guarded_command "$target" "$launcher_cmd" "$tmux_guard_exports"
      ;;
    claude-openrouter)
      agent_openrouter_direct_disabled_message
      return 1
      ;;
    claude)
      if agent_model_is_deepseek "$model"; then
        if ! agent_validate_deepseek_launch "$model" "$repo_dir"; then
          return 1
        fi
        local provider_json base_url api_key_env effort_level provider_root provider_home xdg_config_home xdg_data_home launcher
        provider_json="$(agent_deepseek_config "$repo_dir")" || return 1
        base_url="$(agent_json_get "$provider_json" baseUrl)"
        api_key_env="$(agent_json_get "$provider_json" apiKeyEnv)"
        effort_level="$(agent_json_get "$provider_json" effortLevel)"
        provider_root="$(agent_deepseek_state_dir "$repo_dir" "$session" "$issue")"
        provider_home="$provider_root/home"
        xdg_config_home="$provider_root/xdg/config"
        xdg_data_home="$provider_root/xdg/data"
        launcher="/tmp/${session}-${issue}-autonomous-launcher.sh"
        cat > "$launcher" <<LAUNCHEOF
#!/bin/bash
set -euo pipefail
export WAVEMILL_SESSION='$session'
export WAVEMILL_ISSUE='$issue'
export WAVEMILL_DASHBOARD_PID='$dashboard_pid'
export WAVEMILL_PHASE='$phase_env'
export WAVEMILL_RESOLVED_MODEL='$model'
provider_root='$provider_root'
provider_home='$provider_home'
xdg_config_home='$xdg_config_home'
xdg_data_home='$xdg_data_home'
api_key_env='$api_key_env'
api_key_value="\${!api_key_env:-}"
if [[ -z "\$api_key_value" ]]; then
  echo "Error: DeepSeek model '$model' requires \$api_key_env to be set" >&2
  exit 1
fi
mkdir -p "\$provider_home" "\$xdg_config_home" "\$xdg_data_home"
chmod 700 "\$provider_root" "\$provider_home" "\$xdg_config_home" "\$xdg_data_home" 2>/dev/null || true
$(agent_deepseek_gh_wrapper_snippet "$provider_root")
export HOME="\$provider_home"
export XDG_CONFIG_HOME="\$xdg_config_home"
export XDG_DATA_HOME="\$xdg_data_home"
export WAVEMILL_DEEPSEEK_PROVIDER_ROOT="\$provider_root"
export ANTHROPIC_BASE_URL='$base_url'
export ANTHROPIC_AUTH_TOKEN="\$api_key_value"
export ANTHROPIC_API_KEY="\$api_key_value"
export ANTHROPIC_MODEL='$model'
export ANTHROPIC_DEFAULT_OPUS_MODEL='$model'
export ANTHROPIC_DEFAULT_SONNET_MODEL='$model'
export ANTHROPIC_DEFAULT_HAIKU_MODEL='$model'
export CLAUDE_CODE_SUBAGENT_MODEL='$model'
export CLAUDE_CODE_EFFORT_LEVEL='${effort_level:-medium}'
$(agent_claude_isolated_home_seed_snippet)
$(session_ownership_launch_snippet "$feature_dir" claude-code "$ownership_kind" "$model" "$issue" "${STATE_FILE:-$repo_dir/.wavemill/workflow-state.json}" explicit-key)
cat '$instr_file' | claude${model_flag} --session-id "\$WM_SESSION_REF" --dangerously-skip-permissions
echo "[wavemill] Agent exited (\$?)"
LAUNCHEOF
        chmod +x "$launcher"
        agent_launch_exit_trap_inject "$launcher" "$issue" "$feature_dir" "${ownership_kind:-${phase_env:-}}"
        local launcher_cmd
        printf -v launcher_cmd '%q' "$launcher"
        agent_send_tmux_guarded_command "$target" "$launcher_cmd" "$tmux_guard_exports"
      else
        local launcher="/tmp/${session}-${issue}-autonomous-launcher.sh"
        cat > "$launcher" <<LAUNCHEOF
#!/bin/bash
export WAVEMILL_SESSION='$session'
export WAVEMILL_ISSUE='$issue'
export WAVEMILL_DASHBOARD_PID='$dashboard_pid'
export WAVEMILL_PHASE='$phase_env'
export WAVEMILL_RESOLVED_MODEL='$model'
$(session_ownership_launch_snippet "$feature_dir" claude-code "$ownership_kind" "$model" "$issue" "${STATE_FILE:-$repo_dir/.wavemill/workflow-state.json}" subscription)
cat '$instr_file' | env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN claude${model_flag} --session-id "\$WM_SESSION_REF" --dangerously-skip-permissions
echo "[wavemill] Agent exited (\$?)"
LAUNCHEOF
        chmod +x "$launcher"
        agent_launch_exit_trap_inject "$launcher" "$issue" "$feature_dir" "${ownership_kind:-${phase_env:-}}"
        local launcher_cmd
        printf -v launcher_cmd '%q' "$launcher"
        agent_send_tmux_guarded_command "$target" "$launcher_cmd" "$tmux_guard_exports"
      fi
      ;;
    codex)
      local launcher="/tmp/${session}-${issue}-autonomous-launcher.sh"
      local launcher_cmd=""
      cat > "$launcher" <<LAUNCHEOF
#!/bin/bash
export WAVEMILL_SESSION='$session'
export WAVEMILL_ISSUE='$issue'
export WAVEMILL_DASHBOARD_PID='$dashboard_pid'
export WAVEMILL_PHASE='$phase_env'
export WAVEMILL_RESOLVED_MODEL='$model'
if [[ -n '$issue' ]]; then
  printf '%s\n' "working" > "/tmp/${session}-${issue}-status.txt"
fi
$(session_ownership_launch_snippet "$feature_dir" codex "$ownership_kind" "$model" "$issue" "${STATE_FILE:-$repo_dir/.wavemill/workflow-state.json}")
codex exec${model_flag} $(agent_codex_start_precondition_flags) - < <(printf '%s\n' "\$WM_LAUNCH_NONCE_LINE"; cat '$instr_file')
codex_rc=\$?
if [[ -n "\${STATUS_LOG_FILE:-}" ]]; then
  printf '%s\n' "[wavemill] codex exit code codex=\${codex_rc} issue='$issue'" >> "\$STATUS_LOG_FILE" 2>/dev/null || true
fi
if [[ -n '$issue' && -f '$hooks_dir/wavemill-hook-protocol.sh' ]]; then
  source '$hooks_dir/wavemill-hook-protocol.sh'
  if [[ "\$codex_rc" -eq 0 ]]; then
    wavemill_hook_write 'idle' 'process_exit' "codex exited with code 0" 'codex'
  else
    wavemill_hook_write 'error' 'process_exit' "codex exited with code \$codex_rc" 'codex'
  fi
fi
echo "[wavemill] Agent exited (codex=\${codex_rc})"
LAUNCHEOF
      chmod +x "$launcher"
      agent_launch_exit_trap_inject "$launcher" "$issue" "$feature_dir" "${ownership_kind:-${phase_env:-}}"
      printf -v launcher_cmd '%q' "$launcher"
      agent_send_tmux_guarded_command "$target" "$launcher_cmd" "$tmux_guard_exports"
      ;;
    *)
      # Generic fallback: start the agent, then paste instructions via tmux buffer.
      local exit_file=""
      if [[ -n "$issue" ]]; then
        exit_file="/tmp/wavemill-${session}-${issue}.exit"
        rm -f "$exit_file" 2>/dev/null || true
      fi
      if [[ -n "$exit_file" ]]; then
        agent_send_tmux_guarded_command "$target" "export WAVEMILL_RESOLVED_MODEL='$model'; $agent_cmd${model_flag}; rc=\$?; printf '%s\n' \"\$rc\" > '$exit_file'" "$tmux_guard_exports"
      else
        agent_send_tmux_guarded_command "$target" "export WAVEMILL_RESOLVED_MODEL='$model'; $agent_cmd${model_flag}" "$tmux_guard_exports"
      fi
      sleep 0.3
      local pane_pid=""
      pane_pid=$(tmux display-message -t "$target" -p '#{pane_pid}' 2>/dev/null || echo "")
      if [[ -n "$pane_pid" && -n "$issue" ]]; then
        env WAVEMILL_SESSION="$session" WAVEMILL_ISSUE="$issue" WAVEMILL_DASHBOARD_PID="$dashboard_pid" "$hooks_dir/process-status-monitor.sh" "$pane_pid" "$exit_file" >/dev/null 2>&1 &
      fi
      local instr
      instr="$(cat "$instr_file")"
      tmux set-buffer "$instr"
      tmux paste-buffer -t "$target"
      tmux send-keys -t "$target" C-m
      ;;
  esac
}

_agent_find_issue_window() {
  local session="$1"
  local issue="$2"
  local stored_target

  if [[ -n "${STATE_FILE:-}" && -f "${STATE_FILE:-}" ]] && command -v jq >/dev/null 2>&1; then
    stored_target="$(jq -r --arg issue "$issue" '.tasks[$issue].windowId // empty' "$STATE_FILE" 2>/dev/null || true)"
    if [[ -n "$stored_target" ]] && tmux display-message -p -t "$stored_target" '#{window_id}' >/dev/null 2>&1; then
      printf '%s\n' "$stored_target"
      return 0
    fi
  fi

  tmux list-windows -t "$session" -F '#{window_name}' 2>/dev/null \
    | awk -v prefix="${issue}-" 'index($0, prefix) == 1 { print; exit }'
}

# Resume an agent after a transient API failure without discarding its context.
# If the pane is sitting at an idle shell, dispatch an agent-specific resume
# command. If the agent UI is still active, send a continuation prompt directly
# to the pane so the existing session can pick it up.
#
# Args:
#   $1 = tmux session
#   $2 = issue id
#   $3 = agent command (claude/codex/other)
# Returns: 0 on success, 1 on failure
agent_resume_after_error() {
  local session="$1"
  local issue="$2"
  local agent_cmd="${3:-claude}"
  local window target
  local resume_prompt="The previous attempt encountered a transient API error. Please continue working on the task from where you left off."

  window=$(_agent_find_issue_window "$session" "$issue")
  if [[ -z "$window" ]]; then
    _agent_log_warn "Cannot resume $issue: no tmux window found in session $session"
    return 1
  fi

  target="$(agent_tmux_target "$session" "$window")" || return 1
  if ! tmux list-panes -t "$target" >/dev/null 2>&1; then
    _agent_log_warn "Cannot resume $issue: tmux target $target is unavailable"
    return 1
  fi

  # Helper: send a resume prompt to a live agent TUI with delivery confirmation
  # when the confirmed-send helper is loaded; fall back to plain send-keys when
  # the helper isn't available (adapter-only test contexts). Returns rc from
  # the helper on the confirmed path, 0 on the unverified fallback path.
  _agent_resume_send_confirmed() {
    local _target="$1" _prompt="$2" _issue="$3" _session="$4"
    if declare -F wavemill_pane_send_message >/dev/null 2>&1; then
      if wavemill_pane_send_message "$_target" "$_prompt" "$_issue" "$_session"; then
        return 0
      fi
      _agent_log_warn "Resume prompt for $_issue not confirmed (${WAVEMILL_PANE_MESSAGE_LAST_STATUS:-unknown}: ${WAVEMILL_PANE_MESSAGE_LAST_DETAIL:-})"
      return 1
    fi
    tmux send-keys -t "$_target" "$_prompt" C-m
    _agent_log_debug "Resume prompt sent to $_target without delivery confirmation (helper not loaded)"
    return 0
  }

  if agent_pane_is_ready "$session" "$window"; then
    case "$agent_cmd" in
      claude)
        if claude --help 2>/dev/null | grep -q -- '--resume'; then
          # Shell command to an idle shell, not an agent TUI message. See
          # plan audit #3 in HOK-2765 — pre-existing behavior, left as-is.
          tmux send-keys -t "$target" "env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN claude --resume" C-m
        else
          _agent_resume_send_confirmed "$target" "$resume_prompt" "$issue" "$session" || return 1
        fi
        ;;
      codex)
        _agent_resume_send_confirmed "$target" "$resume_prompt" "$issue" "$session" || return 1
        ;;
      *)
        _agent_resume_send_confirmed "$target" "$resume_prompt" "$issue" "$session" || return 1
        ;;
    esac
  else
    _agent_resume_send_confirmed "$target" "$resume_prompt" "$issue" "$session" || return 1
  fi

  return 0
}

# True when the installed codex CLI accepts --no-daemon (added alongside the
# shared app-server daemon). Probed per launch; older CLIs reject the unknown
# flag, so it is only passed when advertised. WAVEMILL_CODEX_NO_DAEMON (1/0)
# overrides the probe.
agent_codex_supports_no_daemon() {
  if [[ -n "${WAVEMILL_CODEX_NO_DAEMON:-}" ]]; then
    [[ "$WAVEMILL_CODEX_NO_DAEMON" == "1" ]]
    return
  fi
  local probe_supports_no_daemon=0
  if command -v codex >/dev/null 2>&1 && codex --help 2>/dev/null | grep -q -- '--no-daemon'; then
    probe_supports_no_daemon=1
  fi
  [[ "$probe_supports_no_daemon" == "1" ]]
}

# ============================================================================
# AGENT LAUNCH — INTERACTIVE (PLANNING) MODE
# ============================================================================

# agent_launch_exit_trap_inject <launcher> <issue> <feature_dir> <phase>
#
# HOK-3426: append a generated EXIT trap to a generated launcher so the agent's
# own exit status is RECORDED (`.terminal-history.jsonl`, kind `agent-exit`).
# The launcher is the agent process's parent and therefore the only surface
# that observes a hard-killed agent's exit; the pane shell outlives the agent,
# and a name-resolved pane can be a quarantined window, so neither is an exit
# fact. `TaskProgress.agentExited` and the stage disposition consume the record.
agent_launch_exit_trap_inject() {
  local launcher="$1" issue="$2" feature_dir="$3" phase="$4"
  local hooks_dir helper tmp first
  [[ -f "$launcher" && -n "$feature_dir" ]] || return 0
  hooks_dir="$(agent_hooks_dir)"
  [[ -f "$hooks_dir/wavemill-hook-protocol.sh" ]] || return 0

  helper="${launcher%.sh}-exit-record.sh"
  {
    printf '#!/bin/bash\n'
    printf '# HOK-3426 generated launcher exit record. Do not edit.\n'
    printf 'wm_launch_rc="${1:-0}"\n'
    printf 'wm_attempt_ref="${2:-}"\n'
    printf 'source %q >/dev/null 2>&1 || exit 0\n' "$hooks_dir/wavemill-hook-protocol.sh"
    printf 'declare -F wavemill_hook_write_agent_exit >/dev/null 2>&1 || exit 0\n'
    printf 'wavemill_hook_write_agent_exit %q %q %q "$wm_launch_rc" "$wm_attempt_ref"\n' \
      "$issue" "$feature_dir" "$phase"
  } > "$helper" 2>/dev/null || return 0
  chmod +x "$helper" 2>/dev/null || return 0

  tmp="${launcher}.exit-trap.$$"
  {
    IFS= read -r first || true
    printf '%s\n' "$first"
    printf '_WM_LAUNCH_EXIT_RECORD=%q\n' "$helper"
    printf "trap '\$_WM_LAUNCH_EXIT_RECORD \$? \${WM_ATTEMPT_REF:-}' EXIT\n"
    cat
  } < "$launcher" > "$tmp" 2>/dev/null || { rm -f "$tmp" 2>/dev/null; return 0; }
  mv "$tmp" "$launcher" && chmod +x "$launcher" || return 0
  return 0
}

# Launch an agent interactively in a tmux window for user-guided planning.
# Creates a small launcher script that execs the agent with the prompt.
#
# Args:
#   $1 = tmux session name
#   $2 = tmux window name
#   $3 = path to prompt file
#   $4 = agent command name
#   $5 = model ID (optional — when set, passes --model flag to the agent CLI)
#   $6 = agent flags (optional)
#   $7 = abort check command (optional)
#   $8 = issue ID (optional — enables lifecycle status tracking)
#   $9 = launch phase (optional — planning|coding|review). The caller's phase
#        is authoritative; the window/prompt-filename sniff is only the
#        fallback for callers that pass none (HOK-3272: remediation prompts
#        are *-conflict-prompt.txt / *-ready-remediation-prompt.txt).
#   $10 = prompt-driven (optional, "true"): a native coding launch runs $3 as
#        its task instead of rebuilding the coding packet (post-PR
#        remediation). CLI agents always run $3, so it changes nothing there.
# Returns 0 on launch, 2 when the pane prep saw an abort, 3 when the route was
# refused before any agent started (model/agent resolution or native
# preflight; the reason is on stderr), 1 for any other failure.
agent_launch_interactive() {
  local session="$1"
  local window="$2"
  local prompt_file="$3"
  local agent_cmd="$4"
  local model="${5:-}"
  local agent_flags="${6:-}"
  local abort_check_cmd="${7:-}"
  local issue="${8:-}"
  local prompt_driven="${10:-false}"
  local dashboard_pid
  dashboard_pid="$(agent_resolve_dashboard_pid "$session")"
  local repo_dir="${REPO_DIR:-$(pwd)}"
  local role feature_dir launch_phase phase_env
  if [[ -n "${9:-}" ]]; then
    launch_phase="${9}"
  else
    launch_phase="$(agent_normalize_launch_phase "$window" "$prompt_file" 2>/dev/null || true)"
  fi
  role="$(agent_role_from_phase "$launch_phase" 2>/dev/null || true)"
  feature_dir="$(task_feature_dir_resolve "$issue" "${STATE_FILE:-$repo_dir/.wavemill/workflow-state.json}" "$repo_dir" | awk -F '\t' '$1 == "registered" {print $2}')"
  phase_env="${launch_phase:-$window}"
  local ownership_kind
  ownership_kind="$(session_ownership_kind_for_launch "$launch_phase")"

  if [[ -n "$model" ]] && ! agent_validate_model "$model" "${REPO_DIR:-$(pwd)}" >/dev/null 2>&1; then
    local challenge_launch_stage=""
    case "${launch_phase:-}" in
      plan|planning) challenge_launch_stage="plan" ;;
      coding|implementation) challenge_launch_stage="implementation" ;;
      review) challenge_launch_stage="review" ;;
    esac
    if [[ -n "${WAVEMILL_CHALLENGE_VARIED_MODEL:-}" \
      && "$model" == "$WAVEMILL_CHALLENGE_VARIED_MODEL" \
      && -n "$challenge_launch_stage" \
      && "$challenge_launch_stage" == "${WAVEMILL_CHALLENGE_VARIED_STAGE:-}" ]]; then
      echo "Error: challenge varied ${challenge_launch_stage} model '$model' failed validation; refusing fallback substitution" >&2
      return 1
    fi
    local fallback_model=""
    fallback_model="$(agent_default_model_for_cmd "$agent_cmd")"
    if agent_model_looks_like_depth_tag "$model"; then
      _agent_log_warn "Rejecting depth tag '$model' as model ID for $agent_cmd"
    else
      _agent_log_warn "Rejecting invalid model '$model' for $agent_cmd"
    fi

    # Codex must execute the model Hokusai routed. An invalid or newly
    # unlaunchable route cannot be replaced with a launcher-owned default.
    if [[ "$agent_cmd" == "codex" ]]; then
      echo "Error: refusing Codex launch for invalid routed model '$model'" >&2
      return 1
    fi

    if [[ -n "$fallback_model" ]]; then
      if agent_validate_model "$fallback_model" "${REPO_DIR:-$(pwd)}" >/dev/null 2>&1; then
        _agent_log_warn "Falling back to $fallback_model"
        model="$fallback_model"
      else
        _agent_log_warn "Configured fallback '$fallback_model' is invalid; launching without explicit --model override"
        model=""
      fi
    else
      _agent_log_warn "Launching without explicit --model override"
      model=""
    fi
  fi

  if [[ -n "$model" ]]; then
    local requested_model="$model"
    local resolved_model=""
    if ! resolved_model="$(agent_resolve_model "${role:-coder}" "$requested_model" "$repo_dir" 2>/dev/null)"; then
      _agent_log_warn "Failed to resolve model selector '$requested_model' for $agent_cmd"
      return 3
    fi

    # Preflight check: ensure the model is launchable (handles retired models with successors)
    if ! model="$(agent_model_launch_preflight "$resolved_model" "${launch_phase:-coding}" "$repo_dir")"; then
      return 3
    fi

    local resolved_agent
    if ! resolved_agent="$(agent_resolve_from_model "$model" "${launch_phase:-coding}")"; then
      return 3
    fi
    if [[ "$resolved_agent" != "$agent_cmd" ]]; then
      echo "Error: launch agent mismatch for model $model: route resolved $resolved_agent, requested $agent_cmd" >&2
      return 1
    fi
  fi

  if [[ -n "$model" ]] && agent_model_is_deepseek "$model"; then
    if ! agent_validate_deepseek_launch "$model" "$repo_dir"; then
      return 1
    fi
  fi

  local model_flag=""
  if [[ -n "$model" ]]; then
    model_flag=" --model $model"
  fi

  if [[ -n "$agent_flags" ]]; then
    agent_flags=" $agent_flags"
  fi

  if [[ "$agent_cmd" == "codex" ]] && [[ "$agent_flags" != *" --dangerously-bypass-approvals-and-sandbox"* ]]; then
    agent_flags="${agent_flags} --dangerously-bypass-approvals-and-sandbox"
  fi
  # The interactive Codex TUI attaches to the shared app-server daemon (often
  # started by the desktop app). When the daemon and CLI versions differ it
  # stops at a "Cannot use the background server" menu and waits forever for
  # a keypress. Mill launches never want the shared daemon.
  if [[ "$agent_cmd" == "codex" ]] && [[ "$agent_flags" != *" --no-daemon"* ]] && agent_codex_supports_no_daemon; then
    agent_flags="${agent_flags} --no-daemon"
  fi

  local launcher="/tmp/${session}-$(basename "$prompt_file" .txt)-launcher.sh"
  local launcher_cmd=""
  local native_phase="$launch_phase"
  local native_model=""
  local linear_issue
  linear_issue="$(task_identity_linear_id "$issue" 2>/dev/null || printf '%s\n' "$issue")"
  local state_file="${STATE_FILE:-$repo_dir/.wavemill/workflow-state.json}"
  local worktree_dir feature_slug
  worktree_dir="$(task_worktree_resolve "$issue" "$state_file" | awk -F '\t' '$1 == "registered" {print $2}')"
  feature_slug="$(task_feature_slug_resolve "$issue" "$state_file" 2>/dev/null || true)"

  if agent_is_native_cmd "$agent_cmd"; then
    if ! agent_native_launch_preflight "$issue" "$agent_cmd" "$native_phase" "$model" "$repo_dir"; then
      return 3
    fi
    native_model="$(printf '%s' "$AGENT_NATIVE_LAUNCH_LAST_JSON" | jq -r '.model // empty' 2>/dev/null)"
  fi

  local target
  target="$(agent_tmux_target "$session" "$window")" || return 1
  local tmux_guard_exports
  tmux_guard_exports="$(agent_tmux_guard_export_command "$target" "$session" "$issue" "$agent_cmd")" || return 1

  agent_prepare_pane_for_launch "$session" "$window" 15 3 "$abort_check_cmd"
  local prepare_rc=$?
  if [[ "$prepare_rc" -eq 2 ]]; then
    return "$prepare_rc"
  fi
  agent_hydrate_repo_env_in_pane "$target" "$repo_dir"

  agent_write_initial_status "$session" "$issue"
  agent_supersede_terminal_hook "$session" "$issue" "$feature_dir"
  if [[ -n "$role" && -n "$model" ]]; then
    routing_emit_phase "$role" "$model" "$repo_dir" "$feature_dir" || true
  fi

  # Don't use exec — keep the shell alive so the window persists after agent exit
  case "$agent_cmd" in
    native-openai|native-openrouter)
      # A prompt-driven launch (post-PR remediation, HOK-3272) hands the
      # prompt file to the native runtime instead of the rebuilt coding packet.
      local native_prompt_file=""
      [[ "$prompt_driven" == "true" ]] && native_prompt_file="$prompt_file"
      if ! agent_write_native_launcher "$launcher" "$native_phase" "$session" "$issue" "$linear_issue" \
        "$dashboard_pid" "${native_model:-$model}" "$repo_dir" "$worktree_dir" "$feature_slug" "$native_prompt_file"; then
        echo "Error: native agent '$agent_cmd' does not support interactive phase '$native_phase'" >&2
        return 1
      fi
      ;;
    claude-deepseek)
      local tools_dir="${TOOLS_DIR:-$(agent_wavemill_tools_dir)}"
      local lib_dir="${tools_dir%/tools}/shared/lib"
      local env_block resolved_model

      # Validate credentials before touching the pane — fail-fast.
      env_block="$(
        cd "$lib_dir" &&
        agent_run_tsx_tool "$tools_dir/launch-claude-deepseek.ts" \
          --repo "$repo_dir" \
          --session "$session" \
          --issue "$issue" \
          ${model:+--model "$model"}
      )" || {
        local launch_rc=$?
        if [[ "$launch_rc" -eq 2 ]]; then
          echo "Error: Missing DeepSeek API key. Set DEEPSEEK_API_KEY before launching." >&2
        else
          echo "Error: claude-deepseek pre-launch validation failed" >&2
        fi
        return 1
      }

      resolved_model="$(printf '%s\n' "$env_block" | grep '^ANTHROPIC_MODEL=' | head -1 | sed "s/^ANTHROPIC_MODEL='//;s/'$//")"
      local deepseek_state_dir
      deepseek_state_dir="$(printf '%s\n' "$env_block" | grep '^WAVEMILL_DEEPSEEK_STATE_DIR=' | head -1 | sed "s/^WAVEMILL_DEEPSEEK_STATE_DIR='//;s/'$//")"
      local effective_model_flag=""
      if [[ -n "$resolved_model" ]]; then
        effective_model_flag=" --model $resolved_model"
      fi

      cat > "$launcher" <<LAUNCHEOF
#!/bin/bash
set -euo pipefail
export WAVEMILL_SESSION='$session'
export WAVEMILL_ISSUE='$issue'
export WAVEMILL_DASHBOARD_PID='$dashboard_pid'
export WAVEMILL_PHASE='$phase_env'
export WAVEMILL_RESOLVED_MODEL='${resolved_model:-$model}'
if [[ -n '$issue' ]]; then
  printf '%s\n' "working" > "/tmp/${session}-${issue}-status.txt"
fi
tools_dir='$tools_dir'
lib_dir='$lib_dir'
env_block="\$(cd "\$lib_dir" && npx tsx "\$tools_dir/launch-claude-deepseek.ts" --repo '$repo_dir' --session '$session' --issue '$issue'${model:+ --model '$model'} 2>&1)"
launch_rc=\$?
if [[ "\$launch_rc" -eq 2 ]]; then
  echo "Error: Missing DeepSeek API key. Set DEEPSEEK_API_KEY before launching." >&2
  exit 2
elif [[ "\$launch_rc" -ne 0 ]]; then
  echo "Error: claude-deepseek launcher failed (rc=\$launch_rc): \$env_block" >&2
  exit 1
fi
$(agent_deepseek_gh_wrapper_snippet "$deepseek_state_dir")
eval "\$env_block"
$(agent_claude_isolated_home_seed_snippet)
$(session_ownership_launch_snippet "$feature_dir" claude-code "$ownership_kind" "${resolved_model:-$model}" "$issue" "${STATE_FILE:-$repo_dir/.wavemill/workflow-state.json}" explicit-key)
claude${effective_model_flag}${agent_flags} --session-id "\$WM_SESSION_REF" --dangerously-skip-permissions "\$(cat '$prompt_file')"
      echo "[wavemill] Agent exited (\$?)"
LAUNCHEOF
      ;;
    claude-openrouter)
      agent_openrouter_direct_disabled_message
      return 1
      ;;
    claude)
      if agent_model_is_deepseek "$model"; then
        local provider_json base_url api_key_env effort_level provider_root provider_home xdg_config_home xdg_data_home
        provider_json="$(agent_deepseek_config "$repo_dir")" || return 1
        base_url="$(agent_json_get "$provider_json" baseUrl)"
        api_key_env="$(agent_json_get "$provider_json" apiKeyEnv)"
        effort_level="$(agent_json_get "$provider_json" effortLevel)"
        provider_root="$(agent_deepseek_state_dir "$repo_dir" "$session" "$issue")"
        provider_home="$provider_root/home"
        xdg_config_home="$provider_root/xdg/config"
        xdg_data_home="$provider_root/xdg/data"
        cat > "$launcher" <<LAUNCHEOF
#!/bin/bash
set -euo pipefail
export WAVEMILL_SESSION='$session'
export WAVEMILL_ISSUE='$issue'
export WAVEMILL_DASHBOARD_PID='$dashboard_pid'
export WAVEMILL_PHASE='$phase_env'
export WAVEMILL_RESOLVED_MODEL='$model'
provider_root='$provider_root'
provider_home='$provider_home'
xdg_config_home='$xdg_config_home'
xdg_data_home='$xdg_data_home'
api_key_env='$api_key_env'
api_key_value="\${!api_key_env:-}"
if [[ -z "\$api_key_value" ]]; then
  echo "Error: DeepSeek model '$model' requires \$api_key_env to be set" >&2
  exit 1
fi
mkdir -p "\$provider_home" "\$xdg_config_home" "\$xdg_data_home"
chmod 700 "\$provider_root" "\$provider_home" "\$xdg_config_home" "\$xdg_data_home" 2>/dev/null || true
$(agent_deepseek_gh_wrapper_snippet "$provider_root")
export HOME="\$provider_home"
export XDG_CONFIG_HOME="\$xdg_config_home"
export XDG_DATA_HOME="\$xdg_data_home"
export WAVEMILL_DEEPSEEK_PROVIDER_ROOT="\$provider_root"
export ANTHROPIC_BASE_URL='$base_url'
export ANTHROPIC_AUTH_TOKEN="\$api_key_value"
export ANTHROPIC_API_KEY="\$api_key_value"
export ANTHROPIC_MODEL='$model'
export ANTHROPIC_DEFAULT_OPUS_MODEL='$model'
export ANTHROPIC_DEFAULT_SONNET_MODEL='$model'
export ANTHROPIC_DEFAULT_HAIKU_MODEL='$model'
export CLAUDE_CODE_SUBAGENT_MODEL='$model'
export CLAUDE_CODE_EFFORT_LEVEL='${effort_level:-medium}'
$(agent_claude_isolated_home_seed_snippet)
$(session_ownership_launch_snippet "$feature_dir" claude-code "$ownership_kind" "$model" "$issue" "${STATE_FILE:-$repo_dir/.wavemill/workflow-state.json}" explicit-key)
claude${model_flag}${agent_flags} --session-id "\$WM_SESSION_REF" --dangerously-skip-permissions "\$(cat '$prompt_file')"
echo "[wavemill] Agent exited (\$?)"
LAUNCHEOF
      else
        cat > "$launcher" <<LAUNCHEOF
#!/bin/bash
export WAVEMILL_SESSION='$session'
export WAVEMILL_ISSUE='$issue'
export WAVEMILL_DASHBOARD_PID='$dashboard_pid'
export WAVEMILL_PHASE='$phase_env'
export WAVEMILL_RESOLVED_MODEL='$model'
if [[ -n '$issue' ]]; then
  printf '%s\n' "working" > "/tmp/${session}-${issue}-status.txt"
fi
$(session_ownership_launch_snippet "$feature_dir" claude-code "$ownership_kind" "$model" "$issue" "${STATE_FILE:-$repo_dir/.wavemill/workflow-state.json}" subscription)
$(agent_claude_start_precondition_snippet)
env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN claude${model_flag}${agent_flags} --session-id "\$WM_SESSION_REF" --dangerously-skip-permissions "\$(cat '$prompt_file')"
echo "[wavemill] Agent exited (\$?)"
LAUNCHEOF
      fi
      ;;
    codex)
      cat > "$launcher" <<LAUNCHEOF
#!/bin/bash
export WAVEMILL_SESSION='$session'
export WAVEMILL_ISSUE='$issue'
export WAVEMILL_DASHBOARD_PID='$dashboard_pid'
export WAVEMILL_PHASE='$phase_env'
export WAVEMILL_RESOLVED_MODEL='$model'
if [[ -n '$issue' ]]; then
  printf '%s\n' "working" > "/tmp/${session}-${issue}-status.txt"
fi
$(session_ownership_launch_snippet "$feature_dir" codex "$ownership_kind" "$model" "$issue" "${STATE_FILE:-$repo_dir/.wavemill/workflow-state.json}")
codex${model_flag}${agent_flags} $(agent_codex_start_precondition_flags) --no-alt-screen "\$WM_LAUNCH_NONCE_LINE
\$(cat '$prompt_file')"
echo "[wavemill] Agent exited (\$?)"
LAUNCHEOF
      ;;
    *)
      cat > "$launcher" <<LAUNCHEOF
#!/bin/bash
export WAVEMILL_SESSION='$session'
export WAVEMILL_ISSUE='$issue'
export WAVEMILL_DASHBOARD_PID='$dashboard_pid'
export WAVEMILL_PHASE='$phase_env'
export WAVEMILL_RESOLVED_MODEL='$model'
if [[ -n '$issue' ]]; then
  printf '%s\n' "working" > "/tmp/${session}-${issue}-status.txt"
fi
$agent_cmd${model_flag}${agent_flags} "\$(cat '$prompt_file')"
echo "[wavemill] Agent exited (\$?)"
LAUNCHEOF
      ;;
  esac

  chmod +x "$launcher"
  # HOK-3426: the launcher is the agent process's parent, so it is the only
  # surface that observes the agent's own exit — including a hard-killed agent
  # whose harness never writes an idle hook. Record it as an EXIT FACT; the
  # stage disposition settles on that record, never on a pane descendant count.
  # The phase recorded is the launch's session-ownership KIND, not the raw
  # phase token: Ready remediation and conflict resolution launch with the
  # `coding` token but own `ready-remediation` / `conflict-resolution` rows, and
  # the reader scopes exit records by that kind's stage name.
  if ! agent_is_native_cmd "$agent_cmd"; then
    agent_launch_exit_trap_inject "$launcher" "$issue" "$feature_dir" "${ownership_kind:-${phase_env:-}}"
  fi
  printf -v launcher_cmd '%q' "$launcher"

  if [[ "$prepare_rc" -ne 0 ]]; then
    _agent_log_warn "  Pane not ready for send-keys; using respawn-pane fallback"
    local wt_dir
    wt_dir=$(_pane_current_path "$target")
    tmux respawn-pane -k -t "$target" -c "$wt_dir" 2>/dev/null || true
    sleep 0.5
  fi

  local max_retries="${AGENT_LAUNCH_MAX_RETRIES:-3}"
  local settle_delay="${AGENT_LAUNCH_SETTLE_DELAY:-0.2}"
  local enter_delay="${AGENT_LAUNCH_ENTER_DELAY:-0.2}"
  local retry_delay="${AGENT_LAUNCH_RETRY_DELAY:-0.5}"
  local verify_wait="${AGENT_LAUNCH_VERIFY_WAIT:-5}"
  local verify_poll="${AGENT_LAUNCH_VERIFY_POLL:-0.3}"
  local retry=0

  while (( retry < max_retries )); do
    if (( retry > 0 )); then
      _agent_log_warn "  Retry $retry/$((max_retries - 1)): re-dispatching launcher to $target"
      sleep "$retry_delay"
    fi

    if ! agent_pane_is_ready "$session" "$window"; then
      _agent_log_warn "  Pre-send check: pane $target still busy, respawning before retry"
      local wt_dir
      wt_dir=$(_pane_current_path "$target")
      tmux respawn-pane -k -t "$target" -c "$wt_dir" 2>/dev/null || true
      sleep 0.5
    fi

    # A shell can report as the current pane command slightly before readline
    # is actually ready to consume pasted input after a respawn or prior exit.
    sleep "$settle_delay"
    local baseline_command baseline_children
    baseline_command=$(_pane_current_command "$target")
    baseline_children=$(_pane_child_count "$target")
    agent_send_tmux_guarded_command "$target" "$launcher_cmd" "$tmux_guard_exports"
    sleep "$enter_delay"

    if agent_verify_launch "$session" "$window" "$verify_wait" "$verify_poll" "$baseline_command" "$baseline_children"; then
      return 0
    fi

    tmux send-keys -t "$target" C-c 2>/dev/null || true
    sleep "$enter_delay"
    (( retry += 1 ))
  done

  _agent_log_warn "  FAILED: launcher did not start in $target after $max_retries attempts"
  return 1
}

# ============================================================================
# AGENT TERMINATION & PANE READINESS
# ============================================================================

_agent_log_debug() {
  [[ "${DEBUG_AGENT:-}" == "1" ]] || return 0
  echo "$(date '+%H:%M:%S') DEBUG: $*" >&2
}

_agent_log_warn() {
  local msg
  msg="$(date '+%H:%M:%S') WARN: $*"
  if [[ -n "${STATUS_LOG_FILE:-}" ]]; then
    printf '%s\n' "$msg" >> "$STATUS_LOG_FILE" 2>/dev/null || printf '%s\n' "$msg" >&2
  else
    printf '%s\n' "$msg" >&2
  fi
}

_pane_current_command() {
  local target="$1"
  tmux display-message -t "$target" -p '#{pane_current_command}' 2>/dev/null || true
}

_pane_current_path() {
  local target="$1"
  tmux display-message -t "$target" -p '#{pane_current_path}' 2>/dev/null || pwd
}

_pane_child_count() {
  local target="$1"
  local pane_pid
  pane_pid=$(tmux display-message -t "$target" -p '#{pane_pid}' 2>/dev/null || echo "")
  if [[ -z "$pane_pid" ]]; then
    echo ""
    return 0
  fi

  # pgrep exits 1 when there are no children; under pipefail that should still
  # count as zero children rather than aborting the caller.
  {
    pgrep -P "$pane_pid" 2>/dev/null || true
  } | wc -l | tr -d ' '
}

_pane_descendant_pids() {
  local root_pid="$1"
  local queue="$root_pid"
  local seen=" $root_pid "
  local descendants=""

  while [[ -n "$queue" ]]; do
    local next_queue=""
    local pid
    for pid in $queue; do
      local child
      while IFS= read -r child; do
        [[ -z "$child" ]] && continue
        if [[ "$seen" != *" $child "* ]]; then
          descendants+="$child"$'\n'
          next_queue+=" $child"
          seen+=" $child "
        fi
      done < <(pgrep -P "$pid" 2>/dev/null || true)
    done
    queue="${next_queue# }"
  done

  printf '%s' "$descendants"
}

_pane_command_is_shell() {
  local cmd="$1"
  case "$cmd" in
    bash|zsh|sh|fish|dash|ksh) return 0 ;;
    *) return 1 ;;
  esac
}

# Check if a tmux pane is dead or has an idle shell (no foreground children).
# If the pane is dead, it is respawned so a fresh shell is available.
#
# Args:
#   $1 = tmux target (session:window)
# Returns: 0 if pane is idle/ready, 1 if busy
_pane_is_dead_or_idle() {
  local target="$1"

  # Check if pane is dead (shell exited entirely)
  if tmux list-panes -t "$target" -F '#{pane_dead}' 2>/dev/null | grep -q '^1$'; then
    _agent_log_debug "Pane $target is dead, respawning"
    tmux respawn-pane -t "$target" 2>/dev/null || true
    sleep 0.5
    return 0
  fi

  local current_command
  current_command=$(_pane_current_command "$target")
  local children
  children=$(_pane_child_count "$target")
  if _pane_command_is_shell "$current_command"; then
    [[ "$children" == "0" ]] && return 0
    return 1
  fi

  [[ "$children" == "0" ]] && return 0

  return 1
}

# Terminate any running agent in a tmux pane and wait for the shell prompt.
# Uses a graduated escalation strategy:
#   1. Ctrl-C (interrupt generation) → /exit + Ctrl-D (polite exit)
#   2. Poll for process to exit
#   3. Ctrl-C×2 → Ctrl-\ (SIGQUIT) → pkill children
#
# This MUST be called before sending new commands to a pane that may have
# a running agent — otherwise send-keys goes into the agent, not the shell.
#
# Args:
#   $1 = tmux session name
#   $2 = tmux window name
#   $3 = max wait seconds (optional, default 15)
#   $4 = --no-input (optional; terminate by process signal only)
# Returns: 0 if shell is ready, 1 if timed out
agent_terminate_in_pane() {
  local session="$1"
  local window="$2"
  local max_wait="${3:-15}"
  local no_input="${4:-}"
  local target
  target="$(agent_tmux_target "$session" "$window")" || return 1

  # Quick check — maybe nothing is running
  if _pane_is_dead_or_idle "$target"; then
    return 0
  fi

  # A recognised interactive chooser must never receive a key from teardown:
  # its default action can be a durable, provider-owned model migration.  Skip
  # the polite TUI sequence and fall through to the process-signal fallback.
  # This remains a termination, not an answer to the prompt.
  if [[ "$no_input" == "--no-input" ]]; then
    max_wait=0
  else

    # --- Phase 1: Polite exit ---
    # Ctrl-C interrupts any in-progress generation in Claude Code
    tmux send-keys -t "$target" Escape 2>/dev/null || true
    sleep 0.1
    tmux send-keys -t "$target" C-c 2>/dev/null || true
    sleep 1

    if _pane_is_dead_or_idle "$target"; then return 0; fi

    # /exit is the canonical way to exit Claude Code
    tmux send-keys -t "$target" "/exit" C-m 2>/dev/null || true
    sleep 2

    if _pane_is_dead_or_idle "$target"; then return 0; fi

    # Ctrl-D (EOF) exits Codex and most other CLIs
    # ONLY send if a foreground process is still running — Ctrl-D on an idle
    # shell exits the shell itself, which (without remain-on-exit) destroys
    # the tmux window and makes the pane unrecoverable.
    tmux send-keys -t "$target" C-d 2>/dev/null || true
    sleep 0.3

    # --- Phase 2: Poll for exit ---
    local elapsed=0
    while (( elapsed < max_wait )); do
      if _pane_is_dead_or_idle "$target"; then
        return 0
      fi
      sleep 1
      (( elapsed += 1 ))
    done

    # --- Phase 3: Escalate ---
    # Double Ctrl-C (rapid) — some CLIs exit on repeated interrupt
    tmux send-keys -t "$target" C-c C-c 2>/dev/null || true
    sleep 1

    if _pane_is_dead_or_idle "$target"; then
      return 0
    fi

    # Ctrl-\ sends SIGQUIT to the foreground process group
    tmux send-keys -t "$target" C-\\ 2>/dev/null || true
    sleep 1

    if _pane_is_dead_or_idle "$target"; then
      return 0
    fi
  fi

  # Last resort: directly kill child processes of the pane shell
  local pane_pid
  pane_pid=$(tmux display-message -t "$target" -p '#{pane_pid}' 2>/dev/null || echo "")
  if [[ -n "$pane_pid" ]]; then
    pkill -TERM -P "$pane_pid" 2>/dev/null || true
    local descendant_pids
    descendant_pids=$(_pane_descendant_pids "$pane_pid")
    if [[ -n "$descendant_pids" ]]; then
      echo "$descendant_pids" | xargs kill -TERM 2>/dev/null || true
    fi
    sleep 1
    if ! _pane_is_dead_or_idle "$target"; then
      pkill -KILL -P "$pane_pid" 2>/dev/null || true
      if [[ -n "$descendant_pids" ]]; then
        echo "$descendant_pids" | xargs kill -KILL 2>/dev/null || true
      fi
      sleep 0.5
    fi
  fi

  _pane_is_dead_or_idle "$target"
}

# Check if a tmux pane is ready to receive shell commands.
# Returns 0 if the pane's shell has no foreground child processes.
#
# Args:
#   $1 = tmux session name
#   $2 = tmux window name
# Returns: 0 if ready, 1 if busy
agent_pane_is_ready() {
  local session="$1"
  local window="$2"
  local target
  target="$(agent_tmux_target "$session" "$window")" || return 1

  if tmux list-panes -t "$target" -F '#{pane_dead}' 2>/dev/null | grep -q '^1$'; then
    _agent_log_debug "Pane $target is dead during readiness check, respawning"
    tmux respawn-pane -t "$target" 2>/dev/null || true
    sleep 0.5
  fi

  local current_command
  current_command=$(_pane_current_command "$target")
  local pane_pid
  pane_pid=$(tmux display-message -t "$target" -p '#{pane_pid}' 2>/dev/null || echo "")
  if [[ -z "$pane_pid" ]]; then
    # Some lifecycle tests use a minimal tmux mock that accepts send-keys but
    # cannot report pane metadata. In that environment, treat readiness as
    # unverifiable rather than hard-failing the launch.
    return 0
  fi

  if _pane_command_is_shell "$current_command"; then
    local children
    children=$(_pane_child_count "$target")
    [[ "$children" == "0" ]]
    return $?
  fi

  local children
  children=$(_pane_child_count "$target")
  [[ "$children" == "0" ]]
}

# Verify that a launched command actually started in the pane.
# Returns 0 once the pane leaves an idle shell state, 1 on timeout.
#
# Args:
#   $1 = tmux session name
#   $2 = tmux window name
#   $3 = max wait seconds (optional, default 5)
#   $4 = poll interval seconds (optional, default 0.3)
agent_verify_launch() {
  local session="$1"
  local window="$2"
  local max_wait="${3:-5}"
  local poll_interval="${4:-0.3}"
  local baseline_command="${5:-}"
  local baseline_children="${6:-}"
  local target
  target="$(agent_tmux_target "$session" "$window")" || return 1
  local saw_probe_data=0

  local attempts
  attempts=$(awk "BEGIN { v = $max_wait / $poll_interval; if (v < 1) v = 1; printf \"%d\", (v == int(v) ? v : int(v) + 1) }")

  local attempt=1
  local introspection_available=0
  while (( attempt <= attempts )); do
    local current_command children state_changed=0
    current_command=$(_pane_current_command "$target")
    children=$(_pane_child_count "$target")

    if (( attempt == 1 )) \
      && [[ -z "$baseline_command" ]] \
      && [[ -z "${baseline_children:-}" ]] \
      && [[ -z "$current_command" ]] \
      && [[ -z "$children" ]]; then
      _agent_log_warn "Launch could not be verified: tmux pane metadata unavailable for $target; assuming dispatch succeeded"
      return 0
    fi

    if [[ -n "$current_command" || -n "$children" ]]; then
      saw_probe_data=1
      introspection_available=1
    fi
    if [[ -n "$baseline_command" ]] || [[ -n "$baseline_children" ]]; then
      if [[ "$current_command" != "$baseline_command" ]] || [[ "$children" != "${baseline_children:-}" ]]; then
        state_changed=1
      fi
    else
      state_changed=1
    fi

    if (( state_changed )) && [[ -n "$current_command" ]] && ! _pane_command_is_shell "$current_command"; then
      _agent_log_debug "Launch verified: pane $target running '$current_command' (attempt $attempt/$attempts)"
      return 0
    fi

    if (( state_changed )) && [[ -n "$children" ]] && (( children > 0 )); then
      _agent_log_debug "Launch verified: pane $target has $children child process(es) (attempt $attempt/$attempts)"
      return 0
    fi

    if (( attempt < attempts )); then
      sleep "$poll_interval"
    fi
    (( attempt += 1 ))
  done

  if (( ! saw_probe_data )); then
    _agent_log_warn "Launch could not be verified after retries: tmux pane metadata unavailable for $target; assuming dispatch succeeded"
    return 0
  fi

  _agent_log_warn "Launch not verified: pane $target remained at an idle shell for ${max_wait}s"
  return 1
}

agent_wait_for_pane_ready() {
  local session="$1"
  local window="$2"
  local max_wait="${3:-3}"
  local poll_interval="${4:-0.2}"
  local abort_check_cmd="${5:-}"
  local target
  target="$(agent_tmux_target "$session" "$window")" || return 1

  local attempts
  attempts=$(awk "BEGIN { v = $max_wait / $poll_interval; if (v < 1) v = 1; printf \"%d\", (v == int(v) ? v : int(v) + 1) }")

  local attempt=1
  while (( attempt <= attempts )); do
    if [[ -n "$abort_check_cmd" ]] && eval "$abort_check_cmd"; then
      _agent_log_warn "  Pane $target readiness wait interrupted by workflow abort"
      return 2
    fi

    if agent_pane_is_ready "$session" "$window"; then
      if (( attempt > 1 )); then
        _agent_log_debug "Pane $target became ready after $attempt attempts"
      fi
      return 0
    fi

    local current_command children
    current_command=$(_pane_current_command "$target")
    children=$(_pane_child_count "$target")
    _agent_log_debug "Pane $target not ready (attempt $attempt/$attempts, current_command=${current_command:-unknown}, children=${children:-unknown})"
    sleep "$poll_interval"
    (( attempt += 1 ))
  done

  return 1
}

agent_prepare_pane_for_launch() {
  local session="$1"
  local window="$2"
  local terminate_wait="${3:-15}"
  local ready_wait="${4:-3}"
  local abort_check_cmd="${5:-}"
  local target
  target="$(agent_tmux_target "$session" "$window")" || return 1

  if ! agent_terminate_in_pane "$session" "$window" "$terminate_wait"; then
    _agent_log_warn "  Timed out waiting for previous agent to exit in $target"
  fi

  agent_wait_for_pane_ready "$session" "$window" "$ready_wait" 0.2 "$abort_check_cmd"
  local ready_rc=$?
  if [[ "$ready_rc" -eq 0 ]]; then
    return 0
  elif [[ "$ready_rc" -eq 2 ]]; then
    return 2
  fi

  _agent_log_warn "  Pane $target not ready, force-killing children..."
  local pane_pid
  pane_pid=$(tmux display-message -t "$target" -p '#{pane_pid}' 2>/dev/null || echo "")
  if [[ -n "$pane_pid" ]]; then
    pkill -TERM -P "$pane_pid" 2>/dev/null || true
    sleep 0.5
    agent_wait_for_pane_ready "$session" "$window" 1 0.2 "$abort_check_cmd"
    ready_rc=$?
    if [[ "$ready_rc" -eq 2 ]]; then
      return 2
    elif [[ "$ready_rc" -ne 0 ]]; then
      pkill -KILL -P "$pane_pid" 2>/dev/null || true
      sleep 0.5
    fi
  fi

  agent_wait_for_pane_ready "$session" "$window" 1.5 0.2 "$abort_check_cmd"
  ready_rc=$?
  if [[ "$ready_rc" -eq 0 ]]; then
    return 0
  elif [[ "$ready_rc" -eq 2 ]]; then
    return 2
  fi

  _agent_log_warn "  Pane $target STILL not ready after force-kill, respawning pane..."
  tmux respawn-pane -k -t "$target" 2>/dev/null || true
  sleep 0.5

  agent_wait_for_pane_ready "$session" "$window" 2 0.2 "$abort_check_cmd"
  ready_rc=$?
  if [[ "$ready_rc" -eq 2 ]]; then
    return 2
  elif [[ "$ready_rc" -ne 0 ]]; then
    _agent_log_warn "  Pane $target still not ready after respawn"
    return 1
  fi
}

# ============================================================================
# AGENT DISPLAY NAME
# ============================================================================

# Return a human-friendly display name for an agent command.
# Args: $1 = agent command name
agent_name() {
  local cmd="$1"
  case "$cmd" in
    claude) echo "Claude" ;;
    codex)  echo "Codex" ;;
    *)      echo "$cmd" ;;
  esac
}
