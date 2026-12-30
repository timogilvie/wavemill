---
title: Operator-command executor
rule: "One executor per pass; `process_new_monitor_commands` before free-slots check; `process_deferred_monitor_commands` in Phase C."
guard: tools/check-operator-command-executor.ts
group: ops
---
# operator-command-executor invariant (HOK-3768)

One operator-command executor, run once per pass. Task launches are consolidated
through two functions:

1. **`process_new_monitor_commands`** — runs every pass, before the free-slots check,
   with whatever slot count is known at that point. Commands that don't need render
   context execute immediately regardless of slot availability:
   - `re-review <issue>` — re-opens review for an allocated task
   - `advance <issue>` — advances the phase of an allocated task
   - `more` / `m` — expands the backlog view
   - `workflow <issue> <label>` — cycles the workflow choice
   - `quit` / `q` — exits the mill

   Commands that need context (the queue plan and available candidates list) are
   deferred to the second half of the pass:
   - `select <numbers>` / numeric selections — deferred if no visible frame or empty queue context
   - `enter` — deferred if no candidates or no context

2. **`process_deferred_monitor_commands`** — runs in Phase C, after the picker renders
   the queue plan and available candidates. It retries all commands sitting in
   `monitorDeferredCommands` with the real context, allowing `select` and `enter`
   typed earlier (in this pass or previous passes) to launch on the same pass they
   become ready.

The low-level launcher `dispatch_task_and_persist` (:607 in `wavemill-monitor.sh`)
is called only inside `launch_selected_task_lines` (:19953-19980), which is called
by `handle_select_command` and `handle_enter_command` through the unified executors.

## Why

**Incident 2026-12-22**: Operator commands (`re-review`, `advance`) typed at the
`mill>` prompt were never executed when all slots were full. The input reader
appended them to the command queue and woke the monitor, but `monitorCommandOffset`
never advanced and nothing was logged. All 7 slots were held by stuck tasks.

Root cause: "execute a typed operator command" was reachable from multiple branches
of the monitor loop, with inconsistent logic:
- Phase A `commandDrain` (:24317-24330): only handled `quit`, requeued everything else
- Slots-full branch (:24478-24481): called `process_new_monitor_commands 0 "" "" "" ""`
- Free-slots no-candidates branch (:24927): called `process_new_monitor_commands "$free_slots" "" "" "" ""`
- Free-slots backlog-empty branch (:24947): called `process_new_monitor_commands "$free_slots" "" "" "" ""`
- Phase C offer branch (:24767-24908): duplicated the whole `dispatch_task_and_persist`
  logic inline for `select` and `enter`, plus called `execute_or_defer_monitor_command`
  for task commands

Result: stuck tasks filled the slots; the operator needed `re-review` to un-stick them,
but `re-review` was executable only when slots were free — a catch-22. The deferred
command machinery (`process_deferred_monitor_commands`) existed but had zero callers,
so once a command was deferred, it was forgotten.

## Solution

One executor per pass, positioned before the free-slots branch, ensuring every command
typed at the `mill>` prompt is processed at least once. Commands that need context
(queue plan, candidates list) are deferred by `process_new_monitor_commands` with
empty context strings, then retried by `process_deferred_monitor_commands` in Phase C
after rendering. Result:

- `re-review` / `advance` / `more` / `workflow` / `quit` execute immediately at any slot count
- `select` / `enter` defer and retry in the same pass once context is available
- No command is ever forgotten; deferred→retry is the unified second-half path

## Guard

`tools/check-operator-command-executor.ts` (registered in `tools/preflight-guards.txt`).

Allowlist: `tools/operator-command-executor-allowlist.txt` (ratcheting — entries
that over-allow are findings).

Suppress one line: add `# allow-operator-command-executor: <reason>` on the offending
line or the line above.

## User-visible impact

- Zero — `re-review` / `advance` still launch on the first opportunity; `select` / `enter`
  still launch when slots and candidates exist, now with guaranteed retry on the same pass
  if deferred.
- Stuck tasks can now be un-stuck from their own state via `re-review` with all slots full.
