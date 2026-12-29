# HOK-3747 / HOK-3231: force quit mid-stage charges a retry instead of replaying

Sanitised evidence for the race HOK-3747 fixes. No local paths beyond
repo-relative ones, and no operator-identifying details are kept.

## Shape

On 2026-12-18 at 14:37 local time (2026-12-18T19:37:00Z) an operator force
quit the mill (two 'q' keypresses, since a coding task and a review task
were both active) with `raw tmux kill-session`, the pre-HOK-3747 teardown
path. That call tears down the pane without recording anything: it is
indistinguishable, afterward, from the agent process ending on its own.

Two stages were mid-run at the kill:

- **HOK-3442 (coding)**: the Claude launcher — the agent process's own
  parent — recorded the coder's death as a clean `agent-exit`, `exitCode: 0`,
  at 19:37:20Z. Seven minutes later `.recovery-actions.jsonl` (19:38:34Z)
  shows `_request_launch_recovery` spending retry 3/3 under the hard-coded
  decision `native-unclassified`, because nothing distinguished "operator
  killed this on purpose" from "the agent gave up." The task escalated to
  `needs-user` shortly after, for a retry that was never earned.
- **HOK-3688 (review)**: the resumed mill's direct relaunch was held
  (`reviewer-settled`), the settle itself was classified
  `native-unclassified`, and a second retry (2/3) was spent the same way.

Root cause: `quit_and_kill_session` called `tmux kill-session` directly, with
no seam that told the stage-exit machinery *why* the pane died. Resume then
had only the launcher's bare `agent-exit` fact to go on — the same shape a
model giving up produces — so recovery charged a retry and (via the old
hard-coded fallback) stamped it `native-unclassified` for both tasks.

After HOK-3747, `quit_and_kill_session` runs `stage_agent_teardown` for every
active stage (via `wavemill_teardown_active_stages_for_quit`) before killing
the session, which records a `controller-termination` exit fact with
`reason: "operator-quit"` for that stage's attempt. On resume,
`_restore_inflight_task_window_if_missing` reads that reason straight off
`stage_agent_disposition` and replays the stage directly — no
`_request_launch_recovery` call, no retry charged, no `native-unclassified`
decision for either task.

## Files

- `incident.json` — the sanitised timeline (quit instant, both stages' exit
  and recovery-action evidence) and the oracle: once the fix's
  controller-termination fact is present, `gatherTaskProgressInputs` resolves
  `agentExited.source` to `controller-termination` with
  `reason: "operator-quit"` for each stage, taking precedence over the bare
  launcher `agent-exit`; without that fact (the pre-fix shape), only the
  ambiguous launcher exit is visible.
- `../../../../journeys/force-quit-resume.journey.sh` — the end-to-end
  replay: force-quits the mill with a coding task and then a review task in
  flight, resumes after each, and asserts both stages relaunch with the
  retry-stage-failure counter at zero and no `native-unclassified` decision.
- `../../../../../shared/lib/task-progress.hok3747-replay.test.ts` — the
  unit-level replay of this fixture's exit evidence through
  `gatherTaskProgressInputs`.
