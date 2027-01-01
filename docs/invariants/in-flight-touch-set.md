---
title: One in-flight touch set
rule: "`computeInFlightTouchSet` alone decides which files a running task owns, in every phase."
guard: tools/check-in-flight-touch-set.ts
group: task
---

# One in-flight touch set

`computeInFlightTouchSet` (`shared/lib/in-flight-touch-sets.ts`) is the only answer to "which files does this running task own?". It returns the union of:

- the **declared scope**: the `## Files to Modify` / `## Key Files` list that `assessDeclaredScope` reads from the task contract, the same list the review scope guard enforces. A declared directory or glob also covers the tracked files under it. Only a task with no file list falls back to the packet prediction (`predictTouchSetDeterministic`);
- the **branch's own diff** (`computeBranchOwnTouchSet`, HOK-3533): merge base to head, plus staged, unstaged and untracked files.

The function takes no workflow phase. Before HOK-3660 the tool switched from the prediction to the diff at the planning→coding handoff, so a coder with no commits yet was recorded as owning nothing, and the picker offered a task that shared its declared files (HOK-3642 / HOK-3604, 2026-12-12).

An empty set is still *known* when the task declares nothing and changed nothing. A git failure, an unresolved worktree or a pending job is *unknown*, and the picker holds every candidate behind it.

## Cache key

`in_flight_touch_set_gate` resolves the head, the base tip and a digest of the scope files (`plan.md`, `task-packet*.md`, and `.plan-packet-hash`) before it reads the cached marker, and accepts only a marker whose key (`in-flight-v3:<base>:<digest>`) matches. The job discards its result when any of the three moved while it ran. A file added to the sources in `task-contract.ts` must be added to `in_flight_declared_scope_digest`.

The picker rebuilds its cached queue plan when a settled touch set changed, because the plan carries the conflicts it was built with.

**Task-work path filter (HOK-3808):** each builder drops a path when it is mill-owned and untracked (`millOwnedEntry`, `shared/lib/mill-owned-paths.ts`) before returning its set, so a declared or diffed path that is only generated runtime output never becomes a held reason. The held-task detail in `plan-queue-utils.ts` carries only the edge's overlap (`match.files`), never the in-flight task's whole touch set.

Guard: `tools/check-in-flight-touch-set.ts`. It rejects a phase in the tool or in the monitor's gate, job and call site, any use of `computeBranchOwnTouchSet` outside the module, a builder function whose body never reaches the task-work filter, a hardcoded `.wavemill/` path literal or private ignore array, and a held-task detail that reads the in-flight task's whole file list instead of the overlap.
