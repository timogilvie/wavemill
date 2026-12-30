---
title: One behind-base decision
rule: Every open task PR contains its base before it is considered merge-ready, enforced through a single decision point in `promotion-controller.ts`.
guard: tools/check-behind-base-decision.ts
group: queue
---

## Invariant

The mill answers "does this task PR contain its base?" once, through a single implementation in `shared/lib/promotion-controller.ts`: the `isAncestor` check folded into `updateBranchWithBase`. When a task branch is behind its base and the worktree is clean, `updateBranchWithBase` refreshes it through a merge-and-push, then waits for CI at the new head. When it detects a conflict, it routes to the existing conflict-resolution path. No PR is reported merge-ready until this check holds.

## Why

Duplicate logic (in four prior locations, each gated on phase, label, or failure event) meant that task PRs without `wm:ready` labels or in `needs-user` state could sit behind their base for hours, reported as merge-ready by GitHub's `mergeable` field (which only means "no conflicts", not "contains base"). The operator discovered they were behind when going to merge by hand.

**Incident 2026-12-29:** PR #2021 sat green and "MERGEABLE" for ~10 hours without containing the base. When another PR merged and moved the base, the task was parked in `needs-user` (spend budget), so neither the tend lane (which only checks PRs it's actively merging) nor the observer's threshold detector (which skips PRs without `wm:ready`) ever caught it.

## Implementation

- **`isAncestor(ancestor, descendant, repoDir, shellRunner)`** (promoted to export, `promotion-controller.ts`): One ancestry predicate (`git merge-base --is-ancestor`) shared by all decision sites. Replaces the private `isRemoteIntegrationAncestorOfPrHead` in tend-controller and the private count-based pre-checks in the shell wrapper.

- **`updateBranchWithBase` fold-in** (HOK-3796): After fetching, checks if the branch already contains the base via `isAncestor`. If so, returns `not-behind` without touching the worktree. Otherwise, falls through to the existing merge-and-push logic. Replaces four duplicated decision sites:
  - tend-controller's pre-merge rebase gate (only ran for `wm:ready` PRs)
  - Ready failure path's base-merge recovery (only after Ready failed)
  - Ready conflict launch's base-merge (only during conflict resolution)
  - observer's behind-base threshold detector (only on PRs in coding/review/ready, behind by >5 commits)

- **Monitor tick for every open PR** (`monitor_open_pr_base_refresh_tick`, `wavemill-monitor.sh`): Interval-gated, iterates every registered task with a PR, calls `updateBranchWithBase` unconditionally (no phase, label, or queue-state filter), and handles conflicts through the existing `bounded_retry_*` / `escalate_operator_attention` primitives.

## Decisions deleted

- **`BEHIND_BASE_THRESHOLD_COMMITS = 5`**: Threshold-based detection is gone; ancestry check is the only decision. 
- **`coding_compare_commit_counts`** (shell): Commit-count pre-check that avoided calling the CLI when behind < threshold. The CLI now decides via ancestry.
- **`isRemoteIntegrationAncestorOfPrHead`** (tend-controller): Replaced by the shared `isAncestor`.
- **`detectBranchBehindBase`** (observer): Threshold-based detector, now obsolete.

## Inputs that must stop deciding

- GitHub `mergeable` / `mergeStateStatus` as signals of base containment (they only mean "no immediate conflicts").
- Commit counts as the basis for behind-base decisions.

## Related

- [[attempt-lineage]] — task ID derivation, not affected.
- [[head-publication]] — PR branch publication paths, unchanged; `updateBranchWithBase` still publishes through the stage-head seam via `publishStageHead`.
- [[merge-labels]] — `wm:ready` / `wm:blocked` label management, unchanged.
- [[stage-exit-settle]] — stage exit settlement, unchanged; base-merge is a mill-driven rebase, not a stage exit.
