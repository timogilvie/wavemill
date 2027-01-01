---
title: Stage attempt anchor
rule: Bind launch/exit evidence to issue.
guard: tools/check-stage-attempt-anchor.ts
group: launch
---

# Stage attempt anchor

A stage's immutable bound `attemptRef` is the only identity for launch selection
and exit evidence. Rows without that exact task, run and stage-attempt reference
remain evidence but cannot decide disposition, progress or stage cost. Exit
matching does not use a time window. Task write directories are resolved from
the launcher's explicit issue through `task-worktree-resolver`; inherited
feature-directory paths never select a destination.

## Hook record session filtering (HOK-3642)

Every agent hook record is stamped with the writer's session id:

- Claude: `.session_id` / `.sessionId` from stdin payload
- Codex: `.thread_id` / `.thread.id` / `.payload.id` from the event stream

`task-progress.ts` (`deriveTaskProgress`) is the **sole admission site** for the
`agentRecord` field. When a stage launch is known (`launchedSessionRef` is
non-null), only the record whose own `sessionRef` matches is admitted. A
foreign-process record (e.g. a `claude -p` child spawned by a Codex test suite)
or a legacy unstamped record is silently dropped and **never settles a stage**.

When no bound launch is known (pre-anchor tasks), the record passes through
unchanged (backward-compatible with pre-HOK-3642 behaviour).

The guard (`tools/check-stage-attempt-anchor.ts`) enforces two additional rules:

- `selectAgentRecord` must only be called inside `task-progress.ts`
  (the admission site); calling it anywhere else bypasses the filter.
- Shell scripts must not read `.agentRecord` directly from the hook file;
  use `task_progress_cached_json | jq '.agentRecord.state'` instead.

Guard: `tools/check-stage-attempt-anchor.ts`.
