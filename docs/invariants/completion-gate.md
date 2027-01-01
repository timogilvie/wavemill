---
title: Completion gate
rule: "Write `.coding-complete` only via the gate; the intended-file tracker decides dirty paths."
guard: tools/check-completion-gate.ts
group: coding
---
# Coding completion gate (HOK-3514, HOK-3748)

## Rule

Native coding has one completion decision. `.coding-complete` is written only through `executeWholeFileWrite` in `shared/lib/native-agent/tools/mutation-tools.ts`, which calls `evaluateCodingCompletionGate` (`shared/lib/native-agent/completion-gate.ts`) with the task's dirty paths before the marker lands. Never add a second `create_marker` / `write_artifact` tool, and never write the marker on a path that skips the gate.

Which dirty path the coder may commit or discard is decided by one authority, the intended-file tracker (`shared/lib/native-agent/tools/intended-files.ts`): `git_add`, `git_commit` and `discard_owned_path` consult it.

## Accepting a handoff

All readers use `acceptCodingCompletion(featureDir)` in `native-agent/completion-normalizer.ts`. Shell callers use `coding_completion_accepted` via the seam CLI. Only an accepted marker can complete coding. Commit freshness and dirty-tree checks still apply. Reads leave malformed bytes in place while the writer is active.

Native coding can repair invalid output twice within its session. For a settled CLI coder, the monitor preserves the bytes and records the validation errors and rewrite guidance on the failed result. The next bounded coding launch receives the guidance in its prompt. Exhaustion reaches the attention inbox through the existing stage-failure policy.

## Why

HOK-3454 and HOK-3451 (2026-11-11) both parked at needs-user. Each native coder created a file through `run_tests`. The tracker had not recorded it, so `git_add` refused it. Recovery allowed only `git checkout` / `git restore`, which cannot remove an untracked file, and `create_marker` accepted `.coding-complete` on the dirty tree. The gate already existed but had no production caller.

## What the gate reads

`readTaskDirtyPaths` (`shared/lib/worktree-dirty-status.ts`) lists the porcelain status minus Wavemill-owned output. That filter, `isWavemillOwnedDirtyPath`, is the TypeScript twin of `wavemill_owned_dirty_path` in `wavemill-monitor.sh`, so the gate agrees with the monitor's dirty-handoff check. An unreadable status refuses the marker (fail closed).

## Guard

`tools/check-completion-gate.ts` checks both readers and writers during preflight.

- Readers must use the shared acceptance function.
- `executeWholeFileWrite` must reach `evaluateCodingCompletionGate`.
- Only `mutation-tools.ts` may define the `create_marker` and `write_artifact` tools.

Suppress one line with `// allow-completion-gate: <reason>`.
