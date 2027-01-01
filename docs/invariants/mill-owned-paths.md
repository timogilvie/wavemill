---
title: Mill-owned paths
rule: Declare worktree outputs once; unknown paths stay dirty.
guard: tools/check-mill-owned-paths.ts
group: state
---
# Mill-owned paths

Each path Wavemill writes inside a task worktree is declared once in
`shared/lib/mill-owned-paths.ts` with its evidence, telemetry, or runtime
disposition. Dirty-status readers, monitor scope checks, cleanup discard, and
the generated `.gitignore` section use the generated Bash/TypeScript contract.
Unknown paths remain task work; tracked changes are never hidden by the
inventory. Telemetry writers resolve the main milled repository.

Evidence is archive-then-discard. Terminal cleanup captures untracked evidence
through `archiveTaskEvidence` (the `taskEvidenceNames` inventory) and discards a
file only while its bytes match a hash that capture verified (`--release-list`).
An archive failure discards nothing and retains the worktree; bytes written or
never captured after the archive stay on disk. Live tasks never reach discard.

Terminal cleanup may also discard a tracked path declared mill-owned evidence
(such as `.review-result.json`), but only after `archiveTaskEvidence` captures
it and the release-list hash matches its current bytes. This exception is
terminal-cleanup-only; `isMillOwnedDirtyLine` remains unchanged, so every
tracked change is still task work at the completion gate.

Guard: `tools/check-mill-owned-paths.ts` (run by preflight). Update generated
files with `npx tsx tools/check-mill-owned-paths.ts --write`.

## Task-work path filter (HOK-3808)

`isTaskWorkPath`/`filterTaskWorkPaths` decide whether a path is real task work
or filtered output, for both touch-set builders
(`predictTouchSetDeterministic` and `computeInFlightTouchSet`,
`shared/lib/in-flight-touch-sets.ts`): a tracked path always stays task work
regardless of its name (rule 2, above); an untracked path that is mill-owned
(`millOwnedEntry`) or gitignored is filtered output; anything else, untracked
and otherwise unaccounted for, is real new task work. `gatherTaskWorkFacts`
batches the `git ls-files` / `git check-ignore` calls that supply the
`tracked`/`gitignored` facts the predicate reads. The `.wavemill/*` rows
formerly absorbed into a private ignore list inside `in-flight-touch-sets.ts`
now resolve through this inventory instead, so mill-ownership of a
`.wavemill/*` path has one source regardless of which builder asks
(`.wavemill/condition-reconcile.jsonl` is one such declared, gitignored row).
