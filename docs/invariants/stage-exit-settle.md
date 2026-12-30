---
title: Stage-exit settle
rule: "Settle every stage exit before publishing its head; only authorised readers run `git status --porcelain`."
guard: tools/check-stage-exit-settle.ts
group: coding
---
# Stage-Exit Settle Invariant (HOK-3602)

## Rule

Every stage exit that publishes a head must first run `settleStageExit` (TypeScript) or `settle_stage_exit` (shell). The settle step reconciles the agent's git state with the last published head, then delegates to `publishStageHead`. Two shapes are forbidden without an allowlist entry:

1. **Raw `git status --porcelain`** in `shared/lib/` or `tools/` outside the three authorised readers: `worktree-dirty-status.ts`, `task-residue-archive.ts`, and `stage-exit-settle.ts`. Callers must use `readTaskDirtyPaths` / `wavemill_worktree_dirty_status` instead.

2. **`publishStageHead` call sites** outside `branch-publication.ts`, `stage-exit-settle.ts`, and `tools/publish-stage-head.ts` (the CLI wrapper). The two mill-driven stage-less call sites (Ready sync watchdog and promotion controller) carry an explicit `// allow-stage-exit-settle:` comment.

## Why

During the 2026-12-04 reliability run, four rescues were needed because agents left git state that the mill could not publish: `git commit --amend` on a published commit produced a diverged history, and an uncommitted reviewer fix was lost on the next rebase. The five pre-existing code paths that handled these cases (dirty-handoff relaunch, remote-divergence remediation, promotion-controller dirty check, etc.) were inconsistent and incomplete. `settleStageExit` consolidates them into one step that runs at every stage exit.

## What the settle step does

After `stage_agent_teardown` and before `publishStageHead`:

1. **Net-diff apply**: if the local head is not an ancestor of the remote head (agent amended or rebased a published commit), compute `git diff --binary <publishedHead> <exitHead>` and apply it with `git apply -3 --binary --index` on top of the published head, then commit as a mill commit.
2. **Leftover-relaunch** (HOK-3633): if tracked files are uncommitted after a clean exit on a `coding` stage (claude or codex adapter), queue one bounded relaunch of the same agent. The retry bucket is `stage-exit-leftover-<stage>` (e.g. `stage-exit-leftover-coding`), ceiling 1, keyed on the published head SHA (stable across the relaunch). The monitor's `_coding_leftover_relaunch` removes `.coding-complete`, sets stage result back to `running`, and launches the coder again with a remediation prompt listing the leftover paths. If the relaunched coder exits clean, review launches on the full diff. If it exits dirty again, the bucket is exhausted and step 3 runs. Review and Ready stages archive on the first dirty exit (no relaunch). The person-facing `guard_coding_complete_handoff` pause (which blocked on uncommitted output) is replaced by this relaunch; after two dirty exits the leftover is archived and the next stage starts clean. Bucket names are per-stage so coding leftover exhaustion (`stage-exit-leftover-coding`) never vetoes a review or ready retry.
3. **Archive**: if the stage gave up (`.coding-complete` absent, the relaunch budget is exhausted, or `--force-archive-leftovers` is set), archive uncommitted tracked files and untracked files to `.wavemill/evals/artifacts/<issue>/retired-arm-residue/` and `.stale-artifacts/`, then restore the working tree so the next agent starts clean.

## Guard

`tools/check-stage-exit-settle.ts` (preflight) fails on a new raw `git status --porcelain` read outside the authorised readers, or a new `publishStageHead` call site without an inline suppression or allowlist entry.

Suppress one line with `// allow-stage-exit-settle: <reason>` (use `#` in shell), or add a path to `tools/stage-exit-settle-allowlist.txt` with a count and reason.
