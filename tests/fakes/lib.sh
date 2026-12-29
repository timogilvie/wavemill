#!/usr/bin/env bash
# Shared external-edge fakes for tests (HOK-3226).
#
# One fake per external edge, shared by every test that needs it:
#   gh      tests/fakes/bin/gh          stateful, backed by a real bare origin
#   Linear  tests/fakes/linear-fetch-preload.mjs  fetch() interceptor
#   tmux    tests/fakes/bin/tmux        real tmux on a private socket
#   agent   tests/fakes/bin/claude      scripted per-phase agent
#
# Usage (source, then call fakes_setup with an empty scratch dir):
#   source tests/fakes/lib.sh
#   fakes_setup "$TMP"            # builds the world, exports env, prepends PATH
#   fakes_linear_add_issue JRN-1 "Title" Todo
#   fakes_linear_add_issue_from_file fixture-issue.json
#   ... run production code ...
#   fakes_teardown
#
# shellcheck source=../../shared/lib/process-identity.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../../shared/lib/process-identity.sh"
# shellcheck source=gh-state-lock.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/gh-state-lock.sh"

# The world: a bare origin repository at <root>/github.com/<owner>/<repo>.git
# (so code that parses owner/repo out of the remote URL still works), a clone at
# $FAKE_REPO_DIR, gh/Linear state files, and an isolated HOME / git config.
# Nothing here touches the network or the developer's tmux, HOME or gitconfig.
#
# World lifetime (HOK-3329): every fakes_setup records a world in
# /tmp/wmfake-worlds/<id>.json keyed by (ownerPid, ownerStartTime). Exactly one
# function tears it down — fakes_teardown_world — and it is called by three
# things: the owner's EXIT trap (fakes_teardown, the graceful fast path), the
# owner watcher inside the world's private tmux server
# (tests/fakes/world-watcher.sh, which runs when the owner dies untrapped),
# and the startup backstop reaper fakes_reap_stale_worlds (which finishes any
# teardown the watcher itself could not). fakes_spawn registers every long-lived
# child's pgid in the record so teardown can reach the descendants an EXIT trap
# would miss.

FAKES_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FAKES_INSTALL_DIR="$(cd "$FAKES_DIR/../.." && pwd)"
# Shared world registry (HOK-3329): one record per live world, across processes.
FAKES_WORLDS_DIR="/tmp/wmfake-worlds"
FAKES_LEGACY_SWEEP_MINUTES="${FAKES_LEGACY_SWEEP_MINUTES:-10}"
# shellcheck source=../../shared/lib/terminal-backend.sh
source "$FAKES_INSTALL_DIR/shared/lib/terminal-backend.sh"

# The world must not inherit the caller's mill context. Run from inside a mill
# agent pane, WAVEMILL_PHASE / WAVEMILL_ISSUE / WAVEMILL_SESSION and the pane's
# TOOLS_DIR / LIB_DIR (the install, not this checkout) would leak into every
# child: the fake agent CLI would treat an eval judge `claude -p` call as that
# pane's phase launch (no verdict → timeout), and shell helpers would run the
# install's tools. Scrubbed once, at source time, so the WAVEMILL_* a test
# exports after sourcing this file (e.g. a journey's grace override before
# journey_init) survive.
while read -r _fakes_inherited; do
  unset "$_fakes_inherited"
done < <(compgen -e WAVEMILL_ || true)
unset _fakes_inherited TOOLS_DIR LIB_DIR 2>/dev/null || true

fakes_setup() {
  local root="${1:?fakes_setup: scratch dir required}"
  local slug="${2:-acme/journey}"
  local base_branch="${3:-main}"
  # The directory teardown removes; defaults to the fakes root. A journey
  # passes its own temp dir, which holds the fakes root plus its worktrees and
  # logs, so an owner that dies untrapped leaves none of it behind.
  local world_dir="${4:-$root}"
  mkdir -p "$root"/{home,logs,bin}
  root="$(cd "$root" && pwd -P)"
  world_dir="$(cd "$world_dir" && pwd -P)"


  export FAKE_ROOT="$root"
  export FAKE_REPO_SLUG="$slug"
  export FAKE_GH_ORIGIN="$root/github.com/$slug.git"
  export FAKE_REPO_DIR="$root/repo"
  export FAKE_GH_STATE="$root/gh-state.json"
  export FAKE_GH_LOG="$root/logs/gh.jsonl"
  export FAKE_GH_UNHANDLED="$root/logs/gh-unhandled.jsonl"
  export FAKE_LINEAR_STATE="$root/linear-state.json"
  export FAKE_LINEAR_LOG="$root/logs/linear.jsonl"
  export FAKE_LINEAR_UNHANDLED="$root/logs/linear-unhandled.jsonl"
  export FAKE_AGENT_LOG="$root/logs/agent.log"
  export FAKE_AGENT_UNHANDLED="$root/logs/agent-unhandled.jsonl"
  export FAKE_AGENT_TOOLS_DIR="$FAKES_INSTALL_DIR/tools"
  export FAKE_TMUX_LOG="$root/logs/tmux.log"
  # Every bash started from this world reports names it cannot resolve.
  : > "$root/logs/undefined-commands.log"
  export -f command_not_found_handle
  : > "$FAKE_GH_LOG"; : > "$FAKE_GH_UNHANDLED"; : > "$FAKE_LINEAR_LOG"; : > "$FAKE_LINEAR_UNHANDLED"; : > "$FAKE_AGENT_UNHANDLED"

  # tmux sockets must stay under the ~104-byte sun_path limit, so the socket
  # lives in a short /tmp path rather than the (often long) scratch dir.
  if [[ -z "${FAKE_TMUX_REAL:-}" ]]; then
    FAKE_TMUX_REAL="$(term_resolve_real_tmux || true)"
  fi
  export FAKE_TMUX_REAL

  # World lifetime (HOK-3329): record this world keyed by (ownerPid,
  # ownerStartTime) before anything long-lived is spawned. The record is what
  # fakes_teardown_world, the owner watcher and the startup reaper all read.
  # Writing it before the reaper runs keeps this world's dir claimed during the
  # reaper's legacy journey-dir sweep.
  install -d -m 700 "$FAKES_WORLDS_DIR"
  WORLD_ID="$$-$RANDOM"
  WORLD_RECORD="$FAKES_WORLDS_DIR/$WORLD_ID.json"
  WORLD_OWNER_PID=$$
  WORLD_OWNER_START="$(fakes_pid_start_time "$$")"
  export FAKE_TMUX_SOCK="/tmp/wmfake-${WORLD_ID}.sock"
  export WORLD_RECORD WORLD_ID WORLD_OWNER_PID WORLD_OWNER_START
  local _record_tmp="$WORLD_RECORD.tmp.$$"
  jq -n --arg id "$WORLD_ID" --argjson pid "$WORLD_OWNER_PID" --arg start "$WORLD_OWNER_START" \
       --arg world "$world_dir" --arg sock "$FAKE_TMUX_SOCK" --arg fakeRoot "$root" \
    '{schemaVersion:1,id:$id,ownerPid:$pid,ownerStartTime:$start,worldDir:$world,tmuxSocket:$sock,fakeRoot:$fakeRoot,pgids:[]}' \
    > "$_record_tmp" && mv "$_record_tmp" "$WORLD_RECORD"
  fakes_world_log_append "$(jq -c '{world:.}' "$WORLD_RECORD")"
  fakes_reap_stale_worlds

  # Isolated identity: HOME and git config.
  export HOME="$root/home"
  export GIT_CONFIG_GLOBAL="$root/gitconfig"
  export GIT_CONFIG_NOSYSTEM=1
  cat > "$GIT_CONFIG_GLOBAL" <<EOF
[user]
	name = journey
	email = journey@example.invalid
[init]
	defaultBranch = $base_branch
[advice]
	detachedHead = false
EOF

  mkdir -p "$(dirname "$FAKE_GH_ORIGIN")"
  git init -q --bare "$FAKE_GH_ORIGIN"
  git clone -q "$FAKE_GH_ORIGIN" "$FAKE_REPO_DIR" 2>/dev/null
  (
    cd "$FAKE_REPO_DIR"
    git checkout -q -b "$base_branch"
    printf '# journey fixture repo\n' > README.md
    printf 'features/*/\n.wavemill/\n.claude/\n.wavemill-config.local.json\n' > .gitignore
    mkdir -p features && : > features/.gitkeep
    # HOK-3787: the pre-publish CI check runs <worktree>/tests/run-ci-required.sh
    # before a remediation head is pushed and fails closed when it is missing.
    # Seed a passing stub so every journey that publishes a remediation head
    # through the real seam gets a deterministic pass (journeys that exercise
    # the refusal path overwrite it).
    mkdir -p tests
    cat > tests/run-ci-required.sh <<'STUB'
#!/usr/bin/env bash
printf '{"ok":true,"failures":[]}\n'
STUB
    chmod +x tests/run-ci-required.sh
    git add -A
    git commit -q -m "initial commit"
    git push -q origin "$base_branch"
  )

  jq -n --arg repo "$slug" --arg base "$base_branch" \
    '{repo:$repo, defaultBranch:$base, nextPr:1, prs:{}, checks:{default:[{name:"ci",conclusion:"SUCCESS"}]}, requiredChecks:[], faults:[], headLag:{}}' \
    > "$FAKE_GH_STATE"
  jq -n '{issues:{}, transitions:[]}' > "$FAKE_LINEAR_STATE"

  export LINEAR_API_KEY="fake-linear-key"
  export NODE_OPTIONS="--import=$FAKES_DIR/linear-fetch-preload.mjs${NODE_OPTIONS:+ $NODE_OPTIONS}"
  export PATH="$FAKES_DIR/bin:$PATH"
  # HOK-3607: never spawn a real reliability refresh from a test world. The
  # refresh is throttled only by the shell's own SECONDS counter, so every
  # new render subshell starts from zero and would double-background a
  # `report-reliability.ts --since 14d` process that outlives the test.
  export WAVEMILL_SKIP_RELIABILITY_METRIC=1
  # HOK-3787: journeys use fake agents; test runners (run-related.sh,
  # run-ci-required.sh) must fake-pass rather than running the real suite.
  export WAVEMILL_RUN_RELATED_FAKE_RUNNER=1
  unset TMUX TMUX_PANE GH_TOKEN GITHUB_TOKEN 2>/dev/null || true
}

# Bash calls this (4.0+) for a name that is no function, builtin or command, in
# a child process, so it records to the world's log rather than a variable. It
# sees calls whose status and stderr the caller discards. Only the name and
# call site are recorded: arguments can carry credentials.
command_not_found_handle() {
  if [[ -d "${FAKE_ROOT:-}/logs" ]]; then
    printf '%s\t%s:%s\n' "$1" "${BASH_SOURCE[1]:-shell}" "${BASH_LINENO[0]:-0}" \
      >> "$FAKE_ROOT/logs/undefined-commands.log"
  fi
  printf '%s: command not found\n' "$1" >&2
  return 127
}

# Fail, naming each one, if anything in this world called an undefined name.
# Args: optional captured stderr log, searched for bash's own message when this
# bash is too old (macOS /bin/bash 3.2) to run the handler.
fakes_assert_no_undefined_commands() {
  local captured="${1:-}" found
  found="$(sort -u "${FAKE_ROOT:?fakes_assert_no_undefined_commands: call fakes_setup first}/logs/undefined-commands.log")" || return 1
  if (( BASH_VERSINFO[0] < 4 )) && [[ -n "$captured" ]]; then
    found+="$(grep -F 'command not found' "$captured" | sort -u || true)"
  fi
  [[ -n "$found" ]] || return 0
  printf 'undefined command called (name, call site):\n%s\n' "$found" >&2
  return 1
}

fakes_require_tmux() {
  [[ -n "${FAKE_TMUX_REAL:-}" && -x "$FAKE_TMUX_REAL" ]]
}

# ── World lifetime (HOK-3329) ────────────────────────────────────────────────

# `ps -o lstart=` for one pid, or empty when the pid is gone. Recorded at
# fakes_setup and compared verbatim, so a reused pid never looks like the owner.
fakes_pid_start_time() {
  process_identity_start_time "$1"
}

# A world is owned while its owner pid is alive with the recorded start time.
fakes_world_owner_alive() {
  process_identity_alive "$1" "$2"
}

# Optional JSONL of every world and pgid created under FAKES_WORLD_LOG, so a
# runner (run-journeys.sh) can assert its own worlds left nothing behind after
# the records themselves are gone. Unset = no-op.
fakes_world_log_append() {
  [[ -n "${FAKES_WORLD_LOG:-}" ]] || return 0
  printf '%s\n' "$1" >> "$FAKES_WORLD_LOG"
}

# Spawn a long-lived child inside the world: it gets its own process group, and
# the pgid is appended to the world record so fakes_teardown_world can reach
# every descendant with one signal per group — even after the owner's EXIT trap
# is gone. Sets FAKES_LAST_SPAWN_PID in the caller's shell (call it directly,
# not in $(...), so the caller's redirections apply to the child and the
# variable survives).
fakes_spawn() {
  local record="${WORLD_RECORD:?fakes_spawn: WORLD_RECORD not set; call fakes_setup first}"
  local pid pgid tmp
  set -m
  "$@" &
  pid=$!
  set +m
  pgid="$(ps -o pgid= -p "$pid" 2>/dev/null | tr -d ' ' || true)"
  [[ "$pgid" =~ ^[0-9]+$ ]] || { echo "fakes_spawn: could not read pgid for pid=$pid" >&2; return 1; }
  tmp="$record.tmp.$$"
  jq --argjson pgid "$pgid" '.pgids += [$pgid]' "$record" > "$tmp" && mv "$tmp" "$record"
  fakes_world_log_append "$(jq -nc --arg id "$WORLD_ID" --argjson pgid "$pgid" '{id:$id, pgid:$pgid}')"
  # shellcheck disable=SC2034  # read by callers
  FAKES_LAST_SPAWN_PID="$pid"
}

# Rename faults: opt in before spawning the process under test, then arm a
# failure of the next <count> renames whose source is <path>. The fake
# (fault-bin/perl) is the real perl for everything else, so the production
# state-lock release in shared/lib/state-lock.sh runs unmodified and its own
# rename is what fails. Children spawned before the opt-in keep the real perl.
fakes_enable_rename_faults() {
  : "${FAKE_ROOT:?fakes_enable_rename_faults: call fakes_setup first}"
  export FAKE_RENAME_FAULT_DIR="$FAKE_ROOT/rename-faults"
  mkdir -p "$FAKE_RENAME_FAULT_DIR"
  : > "$FAKE_RENAME_FAULT_DIR/hits.log"
  export PATH="$FAKES_DIR/fault-bin:$PATH"
}

# Args: rename source path, optional count (default 1).
fakes_fail_rename_of() {
  local path="${1:?fakes_fail_rename_of: path required}" count="${2:-1}" i
  : "${FAKE_RENAME_FAULT_DIR:?fakes_fail_rename_of: call fakes_enable_rename_faults first}"
  for (( i = 0; i < count; i++ )); do
    printf '%s\n' "$path" > "$FAKE_RENAME_FAULT_DIR/$$.$RANDOM.$i.pending"
  done
  # Publish each token whole: the fake only ever sees a complete *.token file.
  for i in "$FAKE_RENAME_FAULT_DIR"/"$$".*.pending; do
    mv "$i" "${i%.pending}.token"
  done
}

# Renames of <path> the fake has failed so far.
fakes_rename_fault_hits() {
  local path="${1:?fakes_rename_fault_hits: path required}"
  awk -F '\t' -v path="$path" '$1 == path { n++ } END { print n + 0 }' \
    "${FAKE_RENAME_FAULT_DIR:?}/hits.log" 2>/dev/null || echo 0
}

# Start the fake push sink (HOK-3424): an ephemeral loopback HTTP server that
# appends one JSON line per request to <capture> and writes its bound port to
# <port-file>. Registered through fakes_spawn so world teardown kills it.
# Args: capture file, port file. Prints the port once listening.
fakes_start_push_sink() {
  local capture="${1:?fakes_start_push_sink: capture file required}"
  local port_file="${2:?fakes_start_push_sink: port file required}"
  : > "$capture"
  rm -f "$port_file"
  fakes_spawn node "$FAKES_DIR/push-sink.mjs" "$capture" "$port_file" \
    </dev/null >/dev/null 2>&1
  local waited=0
  while [[ ! -s "$port_file" ]]; do
    (( waited++ < 100 )) || { echo "fakes_start_push_sink: sink did not start" >&2; return 1; }
    sleep 0.05
  done
  cat "$port_file"
}

# Start the world's private tmux server. Its first window runs the owner
# watcher (world-watcher.sh), which is both what keeps the server up and what
# tears the world down when the owner dies untrapped: the server daemonizes,
# so it outlives any signal aimed at the owner or the owner's process group.
# Args: session name, start directory, optional window name (default "mill").
fakes_start_world_host() {
  local session="${1:?session required}" cwd="${2:?start directory required}" window="${3:-mill}"
  : "${WORLD_RECORD:?fakes_start_world_host: call fakes_setup first}"
  fakes_require_tmux || { echo "fakes_start_world_host: no real tmux" >&2; return 1; }
  "$FAKE_TMUX_REAL" -S "$FAKE_TMUX_SOCK" new-session -d -s "$session" -n "$window" -c "$cwd" \
    "exec bash $(printf '%q' "$FAKES_DIR/world-watcher.sh") $(printf '%q' "$WORLD_RECORD") $WORLD_OWNER_PID $(printf '%q' "$WORLD_OWNER_START")"
}

# Kill any process still running with FAKE_ROOT=<fakeRoot> in its environment
# (HOK-3770): catches agents in tmux panes that ignored SIGHUP from kill-server
# and are looping on a closed pty. Linux-only (requires /proc/<pid>/environ);
# no-op on non-Linux. Tolerates already-dead pids.
fakes_kill_world_stragglers() {
  local record="${1:?record required}"
  [[ -f "$record" ]] || return 0
  local fake_root
  fake_root="$(jq -r '.fakeRoot // ""' "$record" 2>/dev/null || true)"
  [[ -n "$fake_root" ]] || return 0
  # /proc is Linux-only; skip gracefully on macOS.
  [[ -d /proc ]] || return 0
  local pid env_file
  for env_file in /proc/[0-9]*/environ; do
    [[ -r "$env_file" ]] || continue
    pid="${env_file%/environ}"; pid="${pid##*/proc/}"
    [[ "$pid" =~ ^[0-9]+$ ]] || continue
    # Avoid killing ourselves or our own process group.
    [[ "$pid" == "$$" ]] && continue
    if tr '\0' '\n' < "$env_file" 2>/dev/null | grep -qxF "FAKE_ROOT=$fake_root"; then
      kill -KILL "$pid" 2>/dev/null || true
    fi
  done
}

# Return 0 if $1 is still the group leader of a process that belongs to this
# world — the leader must exist and either carry FAKE_ROOT=$2 in its env
# (Linux /proc) or reference the world dir ($3) or socket ($4) in its args.
# If the pid has gone away, or the pid has been reused by a process outside
# the world, return 1 so the caller skips signalling that pgid (HOK-3770).
_fakes_pgid_in_world() {
  local pgid="$1" fake_root="$2" world="$3" sock="$4"
  [[ "$pgid" =~ ^[0-9]+$ ]] || return 1
  kill -0 "$pgid" 2>/dev/null || return 1
  if [[ -r "/proc/$pgid/environ" ]]; then
    tr '\0' '\n' < "/proc/$pgid/environ" 2>/dev/null \
      | grep -qxF "FAKE_ROOT=$fake_root" && return 0
    return 1
  fi
  local leader_args
  leader_args="$(ps -p "$pgid" -o args= 2>/dev/null || true)"
  [[ -z "$leader_args" ]] && return 1
  [[ -n "$world" && "$leader_args" == *"$world"* ]] && return 0
  [[ -n "$sock" && "$leader_args" == *"$sock"* ]] && return 0
  return 1
}

# Tear down one world: TERM→grace→KILL every pane's process group, kill every
# registered pgid the same way, stop the world's private tmux server, kill any
# straggler processes that have the world's FAKE_ROOT in their environment, and
# remove the socket, world dir and record. The one teardown, called by the
# owner's EXIT trap (fakes_teardown), the owner watcher and the startup reaper.
# Idempotent: safe to re-run after a half-finished teardown.
fakes_teardown_world() {
  local record="${1:?record required}"
  [[ -f "$record" ]] || return 0
  local sock world fake_root pgid pgids real_tmux pane_pids pane_pid pane_pgid
  sock="$(jq -r '.tmuxSocket // ""' "$record" 2>/dev/null || true)"
  world="$(jq -r '.worldDir // ""' "$record" 2>/dev/null || true)"
  fake_root="$(jq -r '.fakeRoot // ""' "$record" 2>/dev/null || true)"
  pgids="$(jq -r '.pgids[]? // empty' "$record" 2>/dev/null || true)"
  real_tmux="${FAKE_TMUX_REAL:-$(term_resolve_real_tmux 2>/dev/null || true)}"
  # Phase 1: TERM every pane's process group and every recorded pgid, so a fake
  # with a HUP trap gets a termination signal it won't ignore before the server
  # reparents its pty (HOK-3770). The grace between TERM and KILL is only paid
  # when something was signalled, so a world with no live panes still tears
  # down in under 1 s.
  local signalled=0
  pane_pids=""
  if [[ -n "$sock" && -n "$real_tmux" && -S "$sock" ]]; then
    pane_pids="$("$real_tmux" -S "$sock" list-panes -a -F '#{pane_pid}' 2>/dev/null || true)"
    for pane_pid in $pane_pids; do
      [[ "$pane_pid" =~ ^[0-9]+$ ]] || continue
      # Skip our own pane: the owner watcher runs teardown from inside the
      # world's tmux server, so its own pane_pid is $$; signalling its pgid
      # would kill the teardown before it finishes.
      [[ "$pane_pid" == "$$" ]] && continue
      pane_pgid="$(ps -o pgid= -p "$pane_pid" 2>/dev/null | tr -d ' ' || true)"
      if [[ "$pane_pgid" =~ ^[0-9]+$ ]]; then
        kill -TERM -- "-$pane_pgid" 2>/dev/null && signalled=1 || true
      fi
    done
  fi
  if [[ -n "$pgids" ]]; then
    for pgid in $pgids; do
      _fakes_pgid_in_world "$pgid" "$fake_root" "$world" "$sock" || continue
      kill -TERM -- "-$pgid" 2>/dev/null && signalled=1 || true
    done
  fi
  # 2 s grace matches the teardown grace documented in
  # docs/invariants/golden-journeys.md, not a per-test wall-clock limit.
  (( signalled == 1 )) && sleep 2
  for pane_pid in $pane_pids; do
    [[ "$pane_pid" =~ ^[0-9]+$ ]] || continue
    [[ "$pane_pid" == "$$" ]] && continue
    pane_pgid="$(ps -o pgid= -p "$pane_pid" 2>/dev/null | tr -d ' ' || true)"
    [[ "$pane_pgid" =~ ^[0-9]+$ ]] && kill -KILL -- "-$pane_pgid" 2>/dev/null || true
  done
  if [[ -n "$pgids" ]]; then
    for pgid in $pgids; do
      _fakes_pgid_in_world "$pgid" "$fake_root" "$world" "$sock" || continue
      kill -KILL -- "-$pgid" 2>/dev/null || true
    done
  fi
  if [[ -n "$sock" ]]; then
    if [[ -n "$real_tmux" && -S "$sock" ]]; then
      "$real_tmux" -S "$sock" kill-server >/dev/null 2>&1 || true
    fi
    rm -f "$sock"
  fi
  # Kill any stragglers that survived the pgid kills and tmux kill-server
  # (e.g. agents in panes that looped on a closed pty after SIGHUP).
  fakes_kill_world_stragglers "$record"
  if [[ "${JOURNEY_KEEP_TMP:-0}" != "1" && -n "$world" && -d "$world" ]]; then
    # Shells reparented by the tmux kill-server above take a moment to finish
    # their own exit traps (zsh writes .zsh_history, bash writes .bash_history,
    # npm/tsx flush cache writes under $HOME). A race here used to leak files
    # under world/home that rm -rf could not rmdir; retry a few times, and
    # KILL anything still rooted in the world between passes (HOK-3607).
    local attempt
    for attempt in 1 2 3; do
      rm -rf "$world" 2>/dev/null && break
      pkill -KILL -f -- "$world/" 2>/dev/null || true
      sleep 0.2
    done
    # Last-pass failures surface through stderr so run-journeys.sh's hygiene
    # check still reports anything left behind.
    [[ -d "$world" ]] && rm -rf "$world"
  fi
  rm -f "$record"
}

# EXIT-trap fast path: tear down this shell's own world.
fakes_teardown() {
  [[ -n "${WORLD_RECORD:-}" ]] || return 0
  fakes_teardown_world "$WORLD_RECORD"
}

# Portable per-test wall-clock limit (HOK-3770). Loaded from a tiny file so
# the shared runners can source it without pulling in the full fakes world.
# shellcheck source=run-limit.sh
source "$FAKES_DIR/run-limit.sh"

# A journey dir from before world records has no live owner when its monitor
# was reparented to pid 1 (the owner shell died), or, with no monitor at all,
# when it is older than FAKES_LEGACY_SWEEP_MINUTES (the age keeps a dir created
# a moment before its own fakes_setup safe).
fakes_legacy_world_orphaned() {
  local dir="$1" pid ppid monitors
  monitors="$(pgrep -f -- "$dir/monitor.env" 2>/dev/null || true)"
  if [[ -n "$monitors" ]]; then
    for pid in $monitors; do
      ppid="$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d ' ' || true)"
      [[ -z "$ppid" || "$ppid" == "1" ]] || return 1
    done
    return 0
  fi
  [[ -n "$(find "$dir" -maxdepth 0 -mmin "+$FAKES_LEGACY_SWEEP_MINUTES" 2>/dev/null)" ]]
}

# Backstop reaper: tear down every recorded world whose owner is gone (the
# watcher itself was killed, or the host rebooted). Runs at the start of every
# fakes_setup and run-journeys.sh. Also sweeps worlds leaked before records
# existed: /tmp/wmfake-<pid>-*.sock servers whose pid is dead, and unclaimed
# ${TMPDIR}/journey-* dirs with no live owner, together with any process still
# running out of them.
fakes_reap_stale_worlds() {
  install -d -m 700 "$FAKES_WORLDS_DIR"
  local record owner start
  for record in "$FAKES_WORLDS_DIR"/*.json; do
    [[ -f "$record" ]] || continue
    owner="$(jq -r '.ownerPid // empty' "$record" 2>/dev/null || true)"
    start="$(jq -r '.ownerStartTime // empty' "$record" 2>/dev/null || true)"
    fakes_world_owner_alive "$owner" "$start" || fakes_teardown_world "$record"
  done

  local sock pid real_tmux
  real_tmux="${FAKE_TMUX_REAL:-$(term_resolve_real_tmux 2>/dev/null || true)}"
  for sock in /tmp/wmfake-*.sock; do
    [[ -e "$sock" ]] || continue
    pid="${sock##*/wmfake-}"; pid="${pid%%-*}"
    [[ "$pid" =~ ^[0-9]+$ ]] || continue
    kill -0 "$pid" 2>/dev/null && continue
    if [[ -n "$real_tmux" && -S "$sock" ]]; then
      "$real_tmux" -S "$sock" kill-server >/dev/null 2>&1 || true
    fi
    rm -f "$sock"
  done

  local world_dir
  for world_dir in "${TMPDIR:-/tmp}"/journey-*; do
    [[ -d "$world_dir" ]] || continue
    # Records store canonical paths (/tmp and $TMPDIR are symlinks on macOS).
    world_dir="$(cd "$world_dir" && pwd -P)" || continue
    if jq -s --arg wd "$world_dir" 'any(.[]; .worldDir == $wd or (.worldDir | startswith($wd + "/")))' \
         "$FAKES_WORLDS_DIR"/*.json 2>/dev/null | grep -qx true; then
      continue
    fi
    fakes_legacy_world_orphaned "$world_dir" || continue
    pkill -KILL -f -- "$world_dir/" 2>/dev/null || true
    rm -rf "$world_dir"
  done
}

# Push a new branch to the fake origin (e.g. the integration branch).
fakes_origin_branch() {
  local branch="$1" from="${2:-main}"
  git --git-dir "$FAKE_GH_ORIGIN" update-ref "refs/heads/$branch" "refs/heads/$from"
  git -C "$FAKE_REPO_DIR" fetch -q origin
}

# Land a commit on <branch> of the fake origin, as another contributor would:
# from a separate scratch clone, never from $FAKE_REPO_DIR (production code
# may be running against that checkout).
fakes_repo_commit() {
  local branch="$1" path="$2" content="$3" message="${4:-fixture change}"
  local clone="$FAKE_ROOT/contributor-clone"
  [[ -d "$clone/.git" ]] || git clone -q "$FAKE_GH_ORIGIN" "$clone"
  (
    cd "$clone"
    git fetch -q origin
    git checkout -q -B "$branch" "origin/$branch"
    mkdir -p "$(dirname "$path")"
    printf '%s\n' "$content" > "$path"
    git add "$path"
    git commit -q -m "$message"
    git push -q origin "$branch"
  )
}

# Mutate the gh fake's state file with a jq program (args after the program
# are passed through to jq, e.g. --arg). Holds the fake's lock (see
# gh-state-lock.sh) so a concurrent gh invocation cannot save the copy it
# loaded before this write over the result — e.g. seeding operator labels on
# the PR the moment it appears, while a `gh pr list` from the running monitor
# is in flight.
fakes_gh_state() {
  local program="$1"; shift
  local tmp="$FAKE_GH_STATE.tmp.$$"
  fakes_gh_state_lock
  if jq "$@" "$program" "$FAKE_GH_STATE" > "$tmp"; then
    mv "$tmp" "$FAKE_GH_STATE"
    fakes_gh_state_unlock
  else
    rm -f "$tmp"
    fakes_gh_state_unlock
    return 1
  fi
}

fakes_linear_add_issue() {
  local identifier="$1" title="$2" state="${3:-Todo}" project="${4:-}"
  local tmp="$FAKE_LINEAR_STATE.tmp.$$"
  jq --arg id "$identifier" --arg title "$title" --arg state "$state" --arg project "$project" \
    '.issues[$id] = {identifier:$id, title:$title, description:("Journey fixture issue " + $id), state:$state}
     + (if $project == "" then {} else {project:$project} end)' \
    "$FAKE_LINEAR_STATE" > "$tmp" && mv "$tmp" "$FAKE_LINEAR_STATE"
}

# Seed an issue from a JSON file ({identifier, title, description, state?,
# project?}) — e.g. a sanitised incident fixture whose description is already
# a detailed task packet.
fakes_linear_add_issue_from_file() {
  local file="$1"
  local tmp="$FAKE_LINEAR_STATE.tmp.$$"
  jq --slurpfile issue "$file" '
      ($issue[0]) as $i
      | .issues[$i.identifier] = ({identifier: $i.identifier, title: $i.title, description: ($i.description // ""), state: ($i.state // "Todo")}
          + (if ($i.project // "") == "" then {} else {project: $i.project} end))' \
    "$FAKE_LINEAR_STATE" > "$tmp" && mv "$tmp" "$FAKE_LINEAR_STATE"
}

fakes_linear_state_of() {
  jq -r --arg id "$1" '.issues[$id].state // empty' "$FAKE_LINEAR_STATE"
}

fakes_gh_pr_field() {
  local number="$1" field="$2"
  jq -r --arg n "$number" --arg f "$field" '.prs[$n][$f] // empty | if type == "array" then join(",") else . end' "$FAKE_GH_STATE"
}
