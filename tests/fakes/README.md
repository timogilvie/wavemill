# Shared external-edge fakes (HOK-3226)

One fake per external edge, shared by every test that needs it, instead of a
per-test stub that encodes one author's belief about how GitHub or Linear
behaves. The fakes are themselves tested against recordings of the real
services (`fakes-contract.test.sh`).

| Edge | Fake | How it hooks in |
|------|------|-----------------|
| GitHub CLI | `gh.mjs` (via `bin/gh`) | PATH. Stateful JSON (`$FAKE_GH_STATE`) backed by a real bare origin (`$FAKE_GH_ORIGIN`): PR heads follow real pushes, `pr merge` writes a real squash/merge commit, conflicts are real. |
| Linear | `linear-fetch-preload.mjs` | `NODE_OPTIONS=--import=…` replaces `fetch` for `api.linear.app/graphql`, so the real Linear tools run unmodified. Refuses every other non-loopback fetch. |
| Hokusai | `linear-fetch-preload.mjs` | Same preload answers the Model 30 predict edge at `https://hokusai.fake/…` from `$FAKE_HOKUSAI_SCRIPT` (`{default, byObjective}`), choosing the response by the request's routing objective; requests are logged to `$FAKE_HOKUSAI_LOG` (HOK-3363). |
| tmux | `bin/tmux` | PATH. The real tmux binary on a private socket (`$FAKE_TMUX_SOCK`). |
| Agent CLI | `bin/claude` | PATH. Runs inside the mill's agent panes and performs each phase's real contract (task packet + plan.md; commit + `.coding-complete`; push + `gh pr create` + review artifacts). |
| Push endpoint | `push-sink.mjs` (via `fakes_start_push_sink`) | An ephemeral loopback HTTP server standing in for the ntfy/webhook `observer.alerts.push.url` points at; appends one JSON line per request to a capture file so a journey can assert exactly how many pushes fired and what they carried (HOK-3424). |

## Using them

```bash
source tests/fakes/lib.sh
fakes_setup "$TMP/world"               # repo, origin, state files, PATH, HOME, NODE_OPTIONS
fakes_linear_add_issue ABC-1 "Title" Todo
fakes_repo_commit main path.txt "content" "message"   # another contributor's push
fakes_gh_state '.checks.byPr["1"] = [{name:"ci",conclusion:"FAILURE"}]'
...
fakes_teardown
```

`fakes_setup` isolates `HOME`, git config and the network; nothing touches the
developer's own tmux, gh auth or Linear workspace.

## World lifetime (HOK-3329)

Every `fakes_setup` records its world in `/tmp/wmfake-worlds/<id>.json`, keyed
by the owner shell's pid and `ps -o lstart=` start time. One function,
`fakes_teardown_world`, kills the world's registered process groups, stops its
private tmux server and removes the socket, world dir and record. It runs from:

- the owner's EXIT trap (`fakes_teardown`);
- the owner watcher (`world-watcher.sh`), the first window of the server that
  `fakes_start_world_host` starts — it tears the world down within seconds of
  the owner dying untrapped (SIGKILL, subagent end, parent-tree kill);
- `fakes_reap_stale_worlds`, at the start of every `fakes_setup` and
  `run-journeys.sh`, for worlds whose watcher died too.

Start long-lived world processes with `fakes_spawn <cmd>` (own process group,
registered in the record; pid in `FAKES_LAST_SPAWN_PID`). The real tmux binary
comes from `term_resolve_real_tmux` (`shared/lib/terminal-backend.sh`), which
skips both Wavemill tmux wrappers. `tools/check-test-world-lifetime.ts` fails
on private `tmux new-session` / `kill-server`, `set -m` launches, `sleep 86400`
placeholders and private tmux resolution.

## Scripting behaviour and faults

gh state file (`$FAKE_GH_STATE`):

| Key | Effect |
|-----|--------|
| `checks.default` / `checks.byPr[n]` / `prs[n].checks` | Check runs, e.g. `[{name:"ci",conclusion:"PENDING"}]`. Drives `pr checks` (exit 8 pending / 1 failed), `statusCheckRollup`, `mergeStateStatus`. |
| `checks.integration` | Check runs reported for integration-branch commits (`commits/<sha>/check-runs`). |
| `requiredChecks` | Branch protection: `pr merge` refuses until these are green. |
| `headLag[n]` | After PR n's head moves, the next N reads still report the old head (GitHub read-after-write lag). |
| `faults` | `[{cmd:"pr view", remaining:1, exit:1, stderr:"HTTP 502"}]` — fail the next matching calls. |
| `strictBehind` | Report `BEHIND` when the base is not an ancestor of the head. |
| `prs[n].overrides` | Force `mergeable` / `mergeStateStatus`. Without one, a PR whose head does not merge cleanly into its base (real `git merge-tree`) reads `CONFLICTING` / `DIRTY`. |
| `prs[n].history` | Written by the fake: ordered `{at, event: labeled\|unlabeled\|merged, label?}` entries, for asserting label/merge ordering. |

Agent: put a bash snippet at `$FAKE_AGENT_SCRIPT_DIR/<phase>` (planning, coding,
review) to replace that phase's default behaviour — e.g. exit with a dirty
tree, never write `.coding-complete`, report review blockers. An optional
`<phase>-launch` snippet captures launch-time evidence before the fake agent
records its session and waits for launch verification.

`bin/codex` delegates to `bin/claude` with the Codex argv. With
`FAKE_CODEX_ROLLOUT=1` it also writes the session's rollout the way Codex does
(`$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<ts>-<thread>.jsonl`: `session_meta`,
the launch prompt with the mill's launch nonce, a final `task_complete`), so
pending Codex ownership refs resolve. A phase snippet may append its own final
event to `$FAKE_CODEX_ROLLOUT_FILE` to stand in for a long session (HOK-3635).

Helper-call env vars for `bin/claude`:

| Var | Effect |
|-----|--------|
| `FAKE_JUDGE_VERDICT_FILE` | When `claude -p` is invoked, emit the file contents as the CLI's `result` (object envelope by default; array envelope when `--verbose` is present). The call is offered the built-in tools recorded from the real CLI (`tests/fixtures/claude-cli/cli-built-in-tools.json`) minus every `--disallowedTools` entry; each call logs `reportToolOffered` to `$FAKE_ROOT/logs/judge-calls.jsonl`. An owned call (`--session-id`) writes its prompt to `FAKE_JUDGE_PROMPT_FILE` when set. |
| `FAKE_JUDGE_REVIEWER_TRIES_REPORT_TOOL` | With `1`, the simulated reviewer first calls `ReportFindings` with the verdict file's findings and then answers with the verdict JSON. The CLI rejects the call as the real one does: `denied` when the tool was disallowed, `rejected` when a severity is outside the CLI's own enum (`important`/`pre_existing`/`nit`). The outcome is logged as `reportTool`. Used by the review-tool-report golden journey (HOK-3800). |

Rename faults (`fault-bin/perl`, opt-in): `fakes_enable_rename_faults` before
spawning the process under test puts a perl on PATH that is the real perl
except for armed renames; `fakes_fail_rename_of <path> [count]` makes the next
`count` renames whose source is `<path>` fail (exit 1, source left in place),
and `fakes_rename_fault_hits <path>` counts them. `shared/lib/state-lock.sh`
releases a lock by renaming it, so arming a lock path makes the production
release fail inside the process that holds the lock
(`monitor-supervisor-recovery` journey).

## Unmodelled calls are failures, not silence

Anything the fakes do not model is appended to `$FAKE_GH_UNHANDLED`,
`$FAKE_LINEAR_UNHANDLED` or `$FAKE_AGENT_UNHANDLED` and fails. Tests should
assert these stay empty (`journey_assert_no_unhandled_fake_calls`), so new
production calls to an external edge are noticed and modelled deliberately.

The same holds for names bash cannot resolve. `fakes_setup` exports a
`command_not_found_handle` that every bash started from the world inherits (the
supervisor, the monitor, agent panes). It appends the name and call site, never
the arguments, to `$FAKE_ROOT/logs/undefined-commands.log`, so a call hidden by
`2>/dev/null || true` still shows. `fakes_assert_no_undefined_commands
[captured-log]` fails and prints each one; `journey_finish` runs it for every
journey. Bash 3.2 (macOS `/bin/bash`) never runs the handler, so there the
assertion searches the captured log for `command not found` instead. A recorded
name is a real finding: define it, delete the call, or guard an optional host
tool with `command -v`. Do not add a list of names to ignore (HOK-3696).

When production starts reading a new gh field, re-record the shapes in
`recordings/` (see its README) and extend `gh.mjs` until the contract test passes.

The shared agent fake exposes `default_task_packet` to seed planning inputs without publishing a plan. The native-planning-synthesis journey uses it before invoking the real native planning launcher with `registerScriptedPiProvider`; approval and downstream stages remain owned by the monitor.
